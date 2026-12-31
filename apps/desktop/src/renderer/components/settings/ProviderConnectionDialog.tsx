import { clearGlmFlashDiscovery } from '../../../shared/glmRealtimeDiscovery';
import { isLegacySub2apiCatalog } from '../../../shared/sub2apiCatalog';
import { useFirstRunGuideConnectionDialog } from '@/features/first-run-guide/firstRunGuideStore';
import { isRealtimeModel, withSpeechApiPresets } from '../../../shared/speechProviderSetup';
import { ProviderNameSearch } from './ProviderNameSearch';
import { providerSearchChoices, type ProviderSearchTarget } from './providerSearch';
import { useDialogExit } from '@/hooks/useDialogExit';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { providerEndpointBindings, canonicalProviderEndpoint, BUNDLED_CATALOG, mergeDiscoveredModelMetadata, openRouterDiscoveryCatalogUrl, pickModelMetadata, type ProviderVideoApi } from '@cindy/model-providers';
import { matchOfficialProviders, bindDetectedProvider, isAgentSelectableModel, isChatEligible, isLoopbackProviderUrl, vertexPublisherModelsUrl } from '@cindy/model-providers';
import type { ProviderConnectionTestResult } from '../../../shared/providerConnectionTest';
import type { DetectedProviderDraft, DetectionCatalog } from '../../../shared/providerDetection';
import { OFFICIAL_API_PRESETS } from './AddProviderWizard';
let detectionRequestSequence = 0;

import * as Dialog from '@radix-ui/react-dialog';
import {
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check,
  ChevronDown,
  CircleHelp,
  Plug,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { SearchInput } from '@/components/ui/search-input';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import { FormField } from '@/components/ui/form-field';
import { Tip } from '@/components/ui/tooltip';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

import { ClaudeMark } from '@/components/icons/ClaudeMark';
import { CodexMark } from '@/components/icons/CodexMark';
import { PiMark } from '@/components/icons/PiMark';
import {
  CustomProviderRuntimeFillOverlay,
  type RuntimeFillDialogState,
} from '@/components/settings/CustomProviderRuntimeFillOverlay';
import { extractIpcError } from '@/utils/ipcError';
import {
  customProviderPartialSaveMessage,
  customProviderWireProtocolForSave,
  piCatalogProviderIdAfterRouteEdit,
  type RuntimeKeys,
} from '@/lib/customProviders';
import { localProviderSetup, useProviderSetupSource } from './providerSetupSource';
import type {
  CodexImageGenerationRestartPolicy,
  CustomProviderUpdateOptions,
} from '@/../shared/customProviderUpdate';
import { uniqueCustomProviderId } from '@/lib/customProviderId';
import { modelsAfterProviderEndpointEdit } from '@/lib/customProviderEndpointEdit';
import {
  areProviderRequestUrlsAllowed,
  canSendHydratedApiKey,
  connectionTestCanUseSaved,
  modelFetchCanReuseSavedCredentials,
  firstProviderChatModel,
  providerConnectionTestRequestSignature,
  providerModelFetchRequestSignature,
  vertexCatalogUnavailable,
  resolveProviderConnectionProbeRoute,
  restoreHydratedApiKey,
  stripCredentialHeaders,
  type CustomProviderAuthMode,
  type ProviderConnectionTestSignatureFields,
  type SavedProviderProbeBaseline,
} from '@/lib/providerModelFetch';
import {
  CUSTOM_PROVIDER_CODEX_WIRE_PROTOCOLS,
  customProviderCodexWireProtocolOption,
} from '@/lib/customProviderWireProtocols';
import {
  applyRuntimeFillFields,
  buildRuntimeFillDiffs,
  cloneRuntimeFillDraft,
  mergeHydratedRuntimeKeys,
  normalizeRuntimeFillSelection,
  runtimeFillEndpointUrlsChanged,
  runtimeFillFieldsForToggle,
  runtimeFillHasUnreviewedConflict,
  runtimeFillSelectedTargetChanged,
  runtimeFillTargetAgents,
  type RuntimeFillDraft,
  type RuntimeFillField,
} from '@/lib/customProviderRuntimeFill';

import {
  isProviderRequestPath,
  presetDisplayName,
  resolvePiModelWireProtocol,
  sortPresetsForRegion,
} from '@cindy/model-providers';
import type {
  AgentKind,
  CustomProviderConfig,
  ProviderPreset,
  ProviderRuntimeModelConfig,
  ProviderView,
  ProviderWireProtocol,
} from '@cindy/model-providers';
import { applyImageLimits, imageLimitFields } from './requestImageLimits';
import { SettingsTextInput } from './SettingsTextInput';
import { ProviderKeySyncCheckbox } from './ProviderKeySyncCheckbox';
import { CURRENT_CINDY_REGION } from '@/../shared/brandRegion';
import { parseContextTokenInput } from '@/../shared/modelContextLimit';
import {
  MAX_CONTEXT_WINDOW_BUDGET,
  MIN_CONTEXT_WINDOW_BUDGET,
} from '@/../shared/sessionContextWindowBudget';
import {
  configuredPresetAgents,
  isConfiguredPresetRuntime,
} from '@/../shared/piRuntimeInitialization';

type DialogAgentKind = Extract<AgentKind, 'claude-code' | 'codex' | 'pi'>;

const AGENTS: DialogAgentKind[] = ['claude-code', 'codex', 'pi'];

const VISIBLE_AGENTS: DialogAgentKind[] = AGENTS;

const TAB_META: Record<
  DialogAgentKind,
  { Mark: typeof ClaudeMark; labelKey: string; helpKey: string }
> = {
  'claude-code': {
    Mark: ClaudeMark,
    labelKey: 'settings.providers.custom.protocol.claude',
    helpKey: 'settings.providers.custom.protocol.claudeDesc',
  },
  codex: {
    Mark: CodexMark,
    labelKey: 'settings.providers.custom.protocol.codex',
    helpKey: 'settings.providers.custom.protocol.codexDesc',
  },
  pi: {
    Mark: PiMark,
    labelKey: 'settings.providers.custom.protocol.pi',
    helpKey: 'settings.providers.custom.protocol.piDesc',
  },
};

const PI_DEFAULT_WIRE: ProviderWireProtocol = 'openai-chat';

function providerUrlErrorKey(authMode: CustomProviderAuthMode, baseUrl: string, modelsUrl?: string) {
  if (areProviderRequestUrlsAllowed(authMode, baseUrl, modelsUrl)) return null;
  for (const value of modelsUrl?.trim() ? [baseUrl, modelsUrl] : [baseUrl]) {
    const url = URL.parse(value);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      return 'settings.providers.custom.errors.baseUrlInvalid';
    }
  }
  return 'settings.providers.custom.errors.noAuthLoopbackOnly';
}

function defaultWireFor(agent: DialogAgentKind): ProviderWireProtocol {
  if (agent === 'claude-code') return 'anthropic-messages';
  if (agent === 'pi') return PI_DEFAULT_WIRE;
  return 'openai-responses';
}

function usesNativeGoogleProtocol(baseUrl: string): boolean {
  if (vertexPublisherModelsUrl(baseUrl)) return true;
  const url = URL.parse(baseUrl);
  return url?.origin === 'https://generativelanguage.googleapis.com' && /^\/v1(?:beta)?\/?$/.test(url.pathname);
}

function acceptsManualContextWindow(id: string, mode: string | undefined): boolean {
  return isChatEligible({ id, mode });
}

function hasPositiveContextWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function hasTrustedContextWindow(
  model: ModelRow | undefined,
  catalogModel: { contextWindowVerified?: boolean } | undefined,
): boolean {
  if (hasPositiveContextWindow(model?.contextWindow)) return true;
  if (catalogModel) return catalogModel.contextWindowVerified === true;
  return hasPositiveContextWindow(model?.discoveredMetadata?.contextWindow);
}

function modelTypeLabelKey(mode: string | undefined): string {
  if (mode === 'chat') return 'settings.providers.models.kindFilter.chat';
  const category: Record<string, string> = {
    evaluation: 'decision', image_generation: 'image', video_generation: 'video', audio_speech: 'tts',
    audio_transcription: 'stt', audio_generation: 'audio', realtime: 'realtime', embedding: 'embedding',
  };
  return mode && category[mode] ? `newChat.modelSelector.category.${category[mode]}`
    : 'settings.providers.connection.modelTypeAutomatic';
}

function bindAddPageProvider(preset: ProviderPreset, baseUrl: string): ProviderPreset | undefined {
  const runtimes = Object.assign({}, ...AGENTS.map(agent =>
    bindDetectedProvider(preset, agent, baseUrl)?.runtimes ?? {}));
  return Object.keys(runtimes).length ? { ...preset, runtimes } : undefined;
}

interface ProviderConnectionDialogProps {
  draft?: DetectedProviderDraft;
  onDetected?: (draft: DetectedProviderDraft) => void;
  initial?: CustomProviderConfig;
  catalogModels?: ProviderView['models'];
  providers?: ProviderView[];
  suspended?: boolean;
  onSelectProvider?: (target: ProviderSearchTarget) => void;
  existingIds?: string[];
  returnFocusRef?: RefObject<HTMLElement | null>;
  focusAgent?: AgentKind;
  onSaved: () => void;
  onClose: () => void;
}

interface ImageGenerationReloadConfirmation {
  config: CustomProviderConfig;
  keys: RuntimeKeys;
  busyCount: number;
  mergeExistingHeaderAgents?: AgentKind[];
}

type ModelRow = ProviderRuntimeModelConfig;

function copyReasoningSettings(model?: ModelRow) {
  if (model?.reasoning === undefined) return {};
  const { reasoning, reasoningEfforts, reasoningDefaultEffort } = model;
  return {
    reasoning,
    ...(reasoningEfforts !== undefined ? { reasoningEfforts: [...reasoningEfforts] } : {}),
    ...(reasoningDefaultEffort ? { reasoningDefaultEffort } : {}),
  };
}

interface ModelPickerState {
  agent: DialogAgentKind;
  models: ModelRow[];
  selected: Set<string>;
  query: string;
}
type DialogChildLayer =
  | { kind: 'preset-menu' }
  | { kind: 'provider-search' }
  | { kind: 'model-picker'; value: ModelPickerState }
  | null;
interface HeaderRow {
  name: string;
  value: string;
}
interface RuntimeFields extends RuntimeFillDraft {
  models: ModelRow[];
  modelRouteBaseUrl?: string;
  headers: HeaderRow[];
  modelsUrl: string;
  piCatalogProviderId?: string;
  catalogPresetId?: string;
  supportsImageGeneration: boolean;
  imageApi?: 'openai-images';
  videoApi?: ProviderVideoApi;
}

function followsDefaultConnection(agent: DialogAgentKind, value: RuntimeFields, source: RuntimeFields): boolean {
  return value.baseUrl.trim() === source.baseUrl.trim() && value.apiKey === source.apiKey &&
    JSON.stringify(value.headers) === JSON.stringify(source.headers) &&
    JSON.stringify(value.models) === JSON.stringify(source.models) &&
    value.wireProtocol === defaultWireFor(agent) && !value.requestPath && !value.modelsUrl &&
    !value.catalogPresetId && !value.piCatalogProviderId && !value.imageApi && !value.videoApi && !value.supportsImageGeneration;
}

function runtimeProbeFields(
  agent: DialogAgentKind,
  runtime: RuntimeFields,
  catalogModels?: ProviderConnectionTestSignatureFields['catalogModels'],
): RuntimeFields & Pick<ProviderConnectionTestSignatureFields, 'catalogModels'> {
  return {
    ...runtime,
    catalogModels,
    requestPath: agent === 'pi' ? '' : runtime.requestPath,
    models: modelsAfterProviderEndpointEdit(runtime.models, runtime.modelRouteBaseUrl, runtime.baseUrl),
  };
}

function canRuntimeUseNativeImageGeneration(runtime: RuntimeFields): boolean {
  return (
    runtime.wireProtocol === 'openai-responses' ||
    runtime.models.some((model) => model.route?.wireProtocol === 'openai-responses')
  );
}

function normalizeRuntimeImageGenerationCapability(
  agent: DialogAgentKind,
  runtime: RuntimeFields,
): RuntimeFields {
  if (
    agent === 'codex' &&
    runtime.supportsImageGeneration &&
    !canRuntimeUseNativeImageGeneration(runtime)
  ) {
    return { ...runtime, supportsImageGeneration: false };
  }
  return runtime;
}

interface TestState {
  status: 'idle' | 'testing' | 'ok' | 'fail';
  code?: string;
  failureMessageKey?: 'settings.providers.custom.test.responsesNotFound';
  modelId?: string;
  latencyMs?: number;
  decision?: ProviderConnectionTestResult['decision'];
  attempts?: ProviderConnectionTestResult['attempts'];
}
const IDLE_TEST: TestState = { status: 'idle' };

function emptyRuntime(agent: DialogAgentKind): RuntimeFields {
  return {
    baseUrl: '',
    requestPath: '',
    apiKey: '',
    wireProtocol: defaultWireFor(agent),
    models: [{ id: '', name: '' }],
    headers: [{ name: '', value: '' }],
    modelsUrl: '',
    piCatalogProviderId: undefined,
    supportsImageGeneration: false,
  };
}

function runtimeHasHiddenSavedHeaders(
  rf: Pick<RuntimeFields, 'headersState'>,
  savedRuntime: CustomProviderConfig['runtimes'][DialogAgentKind] | undefined,
  authMode: CustomProviderAuthMode,
): boolean {
  return (
    authMode === 'apiKey' &&
    rf.headersState === 'configured' &&
    !(savedRuntime?.headers && Object.keys(savedRuntime.headers).length > 0)
  );
}

function runtimeHasUnsavedProtocolChoice(
  agent: DialogAgentKind,
  runtime: RuntimeFields,
  hadConfiguredEndpoint: boolean,
): boolean {
  return !hadConfiguredEndpoint && runtime.wireProtocol !== defaultWireFor(agent);
}

function initRuntimes(initial?: CustomProviderConfig): Record<DialogAgentKind, RuntimeFields> {
  const out: Record<DialogAgentKind, RuntimeFields> = {
    'claude-code': emptyRuntime('claude-code'),
    codex: emptyRuntime('codex'),
    pi: emptyRuntime('pi'),
  };
  if (initial) {
    for (const a of AGENTS) {
      const rc = initial.runtimes[a];
      if (!rc) continue;
      out[a] = normalizeRuntimeImageGenerationCapability(a, {
        baseUrl: rc.baseUrl,
        modelRouteBaseUrl: rc.baseUrl,
        requestPath: a === 'pi' ? '' : (rc.requestPath ?? ''),
        apiKey: '',
        wireProtocol: rc.wireProtocol ?? defaultWireFor(a),
        models: rc.models.length ? rc.models.map((m) => ({ ...m })) : [{ id: '', name: '' }],
        headers:
          rc.headers && Object.keys(rc.headers).length > 0
            ? Object.entries(rc.headers).map(([n, v]) => ({ name: n, value: v }))
            : [{ name: '', value: '' }],
        modelsUrl: rc.modelsUrl ?? '',
        piCatalogProviderId: rc.piCatalogProviderId,
        catalogPresetId: rc.catalogPresetId,
        supportsImageGeneration: a === 'codex' && rc.supportsImageGeneration === true,
        imageApi: rc.imageApi,
        videoApi: rc.videoApi,
        headersState: rc.headersState,
      });
    }
  }
  return out;
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-13 font-medium text-[var(--settings-section-title)]">{children}</span>
  );
}

function PresetDropdown({
  presets,
  appliedPreset,
  onApply,
  label,
  placeholder,
  locale,
  open,
  onOpenChange,
}: {
  presets: ProviderPreset[];
  appliedPreset: string | null;
  onApply: (p: ProviderPreset) => void;
  label: string;
  placeholder: string;
  locale: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const selected = presets.find((p) => p.id === appliedPreset) ?? null;
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button data-settings-search-action="Open the provider preset list"
          pressFeedback={false}
          variant="secondary"
          size="lg"
          type="button"
          aria-label={label}
          className="w-full min-w-0 justify-between gap-2 px-3 font-normal"
        >
          <span
            className={cn(
              'min-w-0 truncate text-left',
              !selected && 'text-[var(--settings-input-placeholder)]',
            )}
          >
            {selected ? presetDisplayName(selected, locale) : placeholder}
          </span>
          <ChevronDown size={14} className="shrink-0" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) event.preventDefault();
        }}
        className={cn(
          'max-h-[280px] w-[var(--radix-popover-trigger-width)] overflow-y-auto rounded-xl p-2',
          'border border-[var(--cmd-palette-border)]',
          'bg-[var(--cmd-palette-bg)] shadow-[shadow:var(--shadow-menu)]',
        )}
      >
        <div data-settings-search-action="List the provider presets that can fill the custom provider draft" className="flex flex-col gap-0.5" role="listbox" aria-label={label}>
          {presets.map((p) => {
            const isSelected = appliedPreset === p.id;
            return (
              <button
                data-settings-search-action="Apply this provider preset to the custom provider draft"
                key={p.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => {
                  onApply(p);
                  onOpenChange(false);
                }}
                className={cn(
                  'flex w-full items-center justify-between rounded-lg px-3 py-2 text-left',
                  'hover:bg-[var(--cmd-palette-item-hover)]',
                  isSelected && 'bg-[var(--cmd-palette-item-hover)]',
                )}
              >
                <span className="truncate text-13 font-medium text-[var(--settings-input-text)]">
                  {presetDisplayName(p, locale)}
                </span>
                {isSelected ? (
                  <Check size={16} className="shrink-0 text-[var(--settings-theme-icon-active)]" />
                ) : null}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ProviderConnectionDialog({
  draft,
  onDetected,
  initial,
  catalogModels,
  providers = [],
  suspended = false,
  onSelectProvider,
  existingIds,
  returnFocusRef,
  focusAgent,
  onSaved: notifySaved,
  onClose: notifyClosed,
}: ProviderConnectionDialogProps) {
  const { t, i18n } = useTranslation();
  const setupSource = useProviderSetupSource();
  const api = setupSource ?? localProviderSetup;
  const dialog = useDialogExit(returnFocusRef);
  const suspendedRef = useRef(suspended);
  useLayoutEffect(() => { suspendedRef.current = suspended; }, [suspended]);
  const { complete: completeGuideConnection, cancel: cancelGuideConnection } = useFirstRunGuideConnectionDialog();
  const onClose = useCallback(() => dialog.close(() => {
    cancelGuideConnection();
    notifyClosed();
  }), [cancelGuideConnection, dialog.close, notifyClosed]);
  const onSaved = useCallback(() => dialog.close(() => {
    completeGuideConnection();
    notifySaved();
  }), [completeGuideConnection, dialog.close, notifySaved]);
  const editing = !!initial;
  const simpleAdding = !editing && !!onDetected;
  const [manualOpen, setManualOpen] = useState(false);
  const catalogModelsRef = useRef(catalogModels);
  const initialOAuth = initial?.auth?.method === 'oauth' ? initial.auth.oauth : undefined;

  const formId = useId();
  const fieldId = (key: string) => `${formId}-${key}`;
  const [imageLimits, setImageLimits] = useState(() => imageLimitFields(initial ?? draft?.config));
  const [imageScope, setImageScope] = useState('');
  const imageFields = imageLimits.get(imageScope) ?? { max: '', margin: '' };
  const [fieldError, setFieldError] = useState<{ id: string; message: string } | null>(null);
  const errorFor = (key: string) =>
    fieldError?.id === fieldId(key) ? fieldError.message : undefined;
  const rowIds = useRef(new WeakMap<object, number>());
  const nextRowId = useRef(0);
  const rowId = useCallback((row: object) => {
    let key = rowIds.current.get(row);
    if (key === undefined) {
      key = nextRowId.current++;
      rowIds.current.set(row, key);
    }
    return key;
  }, []);
  const reportFieldError = useCallback(
    (key: string, message: string) => {
      if (
        key.includes(':manualModel') ||
        key.includes(':manualContextWindow') ||
        key.endsWith(':add-model')
      ) {
        setManualOpen(true);
      }
      if (key.includes(':header:') || key.endsWith(':requestPath') || key.endsWith(':wireProtocol')) setShowAdvanced(true);
      setFieldError({ id: `${formId}-${key}`, message });
    },
    [formId],
  );
  useLayoutEffect(() => {
    if (!fieldError) return;
    const input = document.getElementById(fieldError.id);
    input?.focus();
    input?.scrollIntoView?.({ block: 'nearest' });
  }, [fieldError]);
  const [name, setName] = useState(initial?.name ?? draft?.config.name ?? '');
  const [manualModel, setManualModel] = useState('');
  const [manualModelMode, setManualModelMode] = useState('inherit');
  const [manualContextWindow, setManualContextWindow] = useState('');
  const [manualContextFocusTarget, setManualContextFocusTarget] = useState<{
    id: string;
    seq: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (!manualContextFocusTarget) return;
    document.getElementById(manualContextFocusTarget.id)?.focus();
  }, [manualContextFocusTarget]);
  const [rt, setRt] = useState<Record<DialogAgentKind, RuntimeFields>>(() => {
    const fields = initRuntimes(initial ?? draft?.config);
    if (simpleAdding && !draft) for (const a of AGENTS) fields[a].headers = [];
    if (draft) {
      for (const a of AGENTS) fields[a].apiKey = draft.keys?.[a] ?? (a === draft.agent ? draft.apiKey : '');
      if (simpleAdding) for (const a of AGENTS) if (!draft.config.runtimes[a]) {
        const source = fields[draft.agent as DialogAgentKind];
        fields[a] = { ...fields[a], baseUrl: source.baseUrl, apiKey: source.apiKey,
          headers: source.headers, models: source.models };
      }
    }
    return fields;
  });
  const [activeTab, setActiveTab] = useState<DialogAgentKind>(
    () =>
      draft?.agent ?? (focusAgent && VISIBLE_AGENTS.includes(focusAgent as DialogAgentKind) ? focusAgent as DialogAgentKind : null) ??
      ((initial && VISIBLE_AGENTS.find((a) => initial.runtimes[a])) || (simpleAdding ? 'pi' : 'claude-code')),
  );
  const [hasKey, setHasKey] = useState<Record<DialogAgentKind, boolean>>({
    'claude-code': false,
    codex: false,
    pi: false,
  });
  const [saving, setSaving] = useState(false);
  const [imageGenerationReloadConfirmation, setImageGenerationReloadConfirmation] =
    useState<ImageGenerationReloadConfirmation | null>(null);
  const [selectedAuthMode, setAuthModeState] = useState<CustomProviderAuthMode>(
    initial?.auth?.method === 'oauth'
      ? 'oauth'
      : (initial ?? draft?.config)?.auth?.method === 'none'
        ? 'none'
        : 'apiKey',
  );
  const authMode: CustomProviderAuthMode = simpleAdding && selectedAuthMode !== 'oauth'
    ? rt[activeTab].baseUrl.trim() && Object.values(rt).every(fields =>
        !fields.apiKey.trim() && !fields.headers.some(header => header.name.trim()) &&
        (!fields.baseUrl.trim() || isLoopbackProviderUrl(fields.baseUrl.trim())) &&
        (!fields.modelsUrl.trim() || isLoopbackProviderUrl(fields.modelsUrl.trim())))
      ? 'none' : 'apiKey'
    : selectedAuthMode;
  const authModeRef = useRef(authMode);
  authModeRef.current = authMode;
  const setAuthMode = useCallback((mode: CustomProviderAuthMode) => {
    authModeRef.current = mode;
    setAuthModeState(mode);
  }, []);
  const [oauthFlow, setOauthFlow] = useState<'authorization-code' | 'device-code'>(
    initialOAuth?.flow === 'device-code' ? 'device-code' : 'authorization-code',
  );
  const [oauthFields, setOauthFields] = useState({
    authorizeUrl:
      initialOAuth && initialOAuth.flow !== 'device-code' ? initialOAuth.authorizeUrl : '',
    deviceAuthorizationUrl:
      initialOAuth?.flow === 'device-code' ? initialOAuth.deviceAuthorizationUrl : '',
    tokenUrl: initialOAuth?.tokenUrl ?? '',
    clientId: initialOAuth?.clientId ?? '',
    scopes: initialOAuth?.scopes ?? '',
  });
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showImageGenerationAdvanced, setShowImageGenerationAdvanced] = useState(false);
  const [imageGenerationHelpPinned, setImageGenerationHelpPinned] = useState(false);
  const [imageGenerationHelpHovered, setImageGenerationHelpHovered] = useState(false);
  const [imageGenerationHelpFocused, setImageGenerationHelpFocused] = useState(false);
  const [presets, setPresets] = useState<ProviderPreset[]>(() => [...(BUNDLED_CATALOG.presets ?? [])]);
  const [appliedPreset, setAppliedPreset] = useState<string | null>(null);
  const [childLayer, setChildLayer] = useState<DialogChildLayer>(null);
  const [test, setTest] = useState<Record<DialogAgentKind, TestState>>({
    'claude-code': IDLE_TEST,
    codex: IDLE_TEST,
    pi: IDLE_TEST,
  });
  const [fetchingModels, setFetchingModels] = useState<Record<DialogAgentKind, boolean>>({
    'claude-code': false,
    codex: false,
    pi: false,
  });
  const [modelFetchSummary, setModelFetchSummary] = useState<Partial<Record<DialogAgentKind, {
    signature: string;
    status: 'loading' | 'success' | 'error';
    count?: number;
  }>>>(() => draft?.catalog?.ok && draft.catalog.models ? {
    [draft.agent]: {
      signature: providerModelFetchRequestSignature(rt[draft.agent], authMode),
      status: 'success',
      count: new Set(draft.catalog.models.map(model => model.id)).size,
    },
  } : {});
  const [runtimeFill, setRuntimeFill] = useState<RuntimeFillDialogState | null>(null);
  const picker = childLayer?.kind === 'model-picker' ? childLayer.value : null;
  const providerChoices = useMemo(() => providerSearchChoices(providers, sortPresetsForRegion(withSpeechApiPresets(presets), CURRENT_CINDY_REGION), i18n.language, t('settings.providers.local.title'), t('settings.providers.llamacpp.title'), OFFICIAL_API_PRESETS, !setupSource), [providers, presets, i18n.language, t, setupSource]);
  const presetMenuOpen = childLayer?.kind === 'preset-menu';
  const [keyHydrationReady, setKeyHydrationReady] = useState(!editing);
  const [keyHydrationFailed, setKeyHydrationFailed] = useState<Record<DialogAgentKind, boolean>>({
    'claude-code': false,
    codex: false,
    pi: false,
  });
  const runtimeFillTriggerRef = useRef<HTMLButtonElement>(null);
  const modelPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const imageGenerationHelpTriggerRef = useRef<HTMLButtonElement>(null);
  const imageGenerationHelpPointerLeaveTimerRef = useRef<number | null>(null);
  const imageGenerationHelpFocusPreviewSuppressedRef = useRef(false);
  const imageGenerationHelpPointerPreviewSuppressedRef = useRef(false);
  const imageGenerationHelpPointerInsideRef = useRef(false);
  const imageGenerationHelpPointerSuppressionFrameRef = useRef<number | null>(null);
  const imageGenerationHelpPointerSuppressionGenerationRef = useRef(0);
  const modelFetchInFlightRef = useRef(false);
  const dialogPanelRef = useRef<HTMLDivElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const childLayerRef = useRef(childLayer);
  const runtimeFillRef = useRef(runtimeFill);
  const savingRef = useRef(saving);
  const imageGenerationReloadConfirmationRef = useRef(imageGenerationReloadConfirmation);
  const onCloseRef = useRef(onClose);
  const showImageGenerationHelp =
    imageGenerationHelpPinned || imageGenerationHelpHovered || imageGenerationHelpFocused;

  const cancelImageGenerationHelpPointerLeave = useCallback(() => {
    if (imageGenerationHelpPointerLeaveTimerRef.current === null) return;
    window.clearTimeout(imageGenerationHelpPointerLeaveTimerRef.current);
    imageGenerationHelpPointerLeaveTimerRef.current = null;
  }, []);
  const cancelImageGenerationHelpPointerSuppression = useCallback(() => {
    imageGenerationHelpPointerSuppressionGenerationRef.current += 1;
    if (imageGenerationHelpPointerSuppressionFrameRef.current !== null) {
      window.cancelAnimationFrame(imageGenerationHelpPointerSuppressionFrameRef.current);
      imageGenerationHelpPointerSuppressionFrameRef.current = null;
    }
    imageGenerationHelpPointerPreviewSuppressedRef.current = false;
  }, []);
  const suppressImageGenerationHelpPointerForExitFrame = useCallback(() => {
    cancelImageGenerationHelpPointerSuppression();
    if (!imageGenerationHelpPointerInsideRef.current) return;
    imageGenerationHelpPointerPreviewSuppressedRef.current = true;
    const generation = imageGenerationHelpPointerSuppressionGenerationRef.current;
    imageGenerationHelpPointerSuppressionFrameRef.current = window.requestAnimationFrame(() => {
      if (imageGenerationHelpPointerSuppressionGenerationRef.current !== generation) return;
      imageGenerationHelpPointerSuppressionFrameRef.current = null;
      imageGenerationHelpPointerPreviewSuppressedRef.current = false;
    });
  }, [cancelImageGenerationHelpPointerSuppression]);
  const closeImageGenerationHelp = useCallback(() => {
    cancelImageGenerationHelpPointerLeave();
    setImageGenerationHelpPinned(false);
    setImageGenerationHelpHovered(false);
    setImageGenerationHelpFocused(false);
  }, [cancelImageGenerationHelpPointerLeave]);
  const resetImageGenerationHelp = useCallback(() => {
    cancelImageGenerationHelpPointerSuppression();
    imageGenerationHelpFocusPreviewSuppressedRef.current = false;
    imageGenerationHelpPointerInsideRef.current = false;
    closeImageGenerationHelp();
  }, [cancelImageGenerationHelpPointerSuppression, closeImageGenerationHelp]);
  const dismissImageGenerationHelp = useCallback(
    (restoreTriggerFocus: boolean) => {
      imageGenerationHelpFocusPreviewSuppressedRef.current = true;
      suppressImageGenerationHelpPointerForExitFrame();
      closeImageGenerationHelp();
      if (restoreTriggerFocus) {
        imageGenerationHelpTriggerRef.current?.focus({ preventScroll: true });
      }
    },
    [closeImageGenerationHelp, suppressImageGenerationHelpPointerForExitFrame],
  );
  const previewImageGenerationHelp = useCallback(() => {
    cancelImageGenerationHelpPointerLeave();
    setImageGenerationHelpHovered(true);
  }, [cancelImageGenerationHelpPointerLeave]);
  const scheduleImageGenerationHelpPointerLeave = useCallback(() => {
    cancelImageGenerationHelpPointerLeave();
    imageGenerationHelpPointerLeaveTimerRef.current = window.setTimeout(() => {
      imageGenerationHelpPointerLeaveTimerRef.current = null;
      setImageGenerationHelpHovered(false);
    }, 100);
  }, [cancelImageGenerationHelpPointerLeave]);
  useEffect(() => {
    return () => {
      cancelImageGenerationHelpPointerLeave();
      cancelImageGenerationHelpPointerSuppression();
      imageGenerationHelpFocusPreviewSuppressedRef.current = false;
      imageGenerationHelpPointerInsideRef.current = false;
    };
  }, [cancelImageGenerationHelpPointerLeave, cancelImageGenerationHelpPointerSuppression]);
  useLayoutEffect(() => {
    childLayerRef.current = childLayer;
    runtimeFillRef.current = runtimeFill;
    savingRef.current = saving;
    imageGenerationReloadConfirmationRef.current = imageGenerationReloadConfirmation;
    onCloseRef.current = onClose;
  }, [childLayer, imageGenerationReloadConfirmation, onClose, runtimeFill, saving]);

  const dismissTopmostLayer = useCallback(() => {
    if (imageGenerationReloadConfirmationRef.current) {
      if (savingRef.current) return;
      imageGenerationReloadConfirmationRef.current = null;
      setImageGenerationReloadConfirmation(null);
      return;
    }
    if (runtimeFillRef.current) {
      runtimeFillRef.current = null;
      setRuntimeFill((current) => (current ? null : current));
      return;
    }
    const activeLayer = childLayerRef.current;
    if (activeLayer) {
      childLayerRef.current = null;
      setChildLayer((current) => (current === activeLayer ? null : current));
      return;
    }
    if (savingRef.current) return;
    onCloseRef.current();
  }, []);

  useEffect(() => {
    if (suspended) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (imageGenerationReloadConfirmationRef.current) {
        event.preventDefault();
        event.stopPropagation();
        dismissTopmostLayer();
        return;
      }
      if (showImageGenerationHelp) {
        event.preventDefault();
        event.stopPropagation();
        dismissImageGenerationHelp(true);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      dismissTopmostLayer();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [dismissImageGenerationHelp, dismissTopmostLayer, showImageGenerationHelp, suspended]);

  const rtRef = useRef(rt);
  useLayoutEffect(() => {
    const previousCatalogModels = catalogModelsRef.current;
    catalogModelsRef.current = catalogModels;
    const changedAgents = AGENTS.filter(agent =>
      firstProviderChatModel(rtRef.current[agent].models, previousCatalogModels?.[agent], rtRef.current[agent].baseUrl)?.id !==
      firstProviderChatModel(rtRef.current[agent].models, catalogModels?.[agent], rtRef.current[agent].baseUrl)?.id);
    if (changedAgents.length) setTest(previous => {
      const next = { ...previous };
      for (const agent of changedAgents) next[agent] = IDLE_TEST;
      return next;
    });
  }, [catalogModels]);
  const setRtSynced = useCallback(
    (
      fn: (prev: Record<DialogAgentKind, RuntimeFields>) => Record<DialogAgentKind, RuntimeFields>,
    ) => {
      setRt((prev) => {
        const updated = { ...fn(prev) };
        if (simpleAdding) {
          const source = activeTab;
          for (const agent of AGENTS) {
            if (agent === source || !followsDefaultConnection(agent, prev[agent], prev[source])) continue;
            const next = { ...updated[agent] };
            for (const field of ['baseUrl', 'apiKey', 'headers', 'models'] as const) {
              if (JSON.stringify(prev[agent][field]) === JSON.stringify(prev[source][field]) &&
                  JSON.stringify(updated[agent][field]) === JSON.stringify(prev[agent][field])) {
                Object.assign(next, { [field]: updated[source][field] });
              }
            }
            updated[agent] = next;
          }
        }
        const normalized = Object.fromEntries(
          AGENTS.map((agent) => [
            agent,
            normalizeRuntimeImageGenerationCapability(agent, updated[agent]),
          ]),
        ) as Record<DialogAgentKind, RuntimeFields>;
        for (const agent of AGENTS) {
          for (const kind of ['models', 'headers'] as const) {
            const before = prev[agent][kind];
            const after = normalized[agent][kind];
            if (before.length !== after.length) continue;
            after.forEach((row, index) => {
              if (!rowIds.current.has(row)) rowIds.current.set(row, rowId(before[index]));
            });
          }
        }
        rtRef.current = normalized;
        return normalized;
      });
    },
    [rowId, simpleAdding, activeTab],
  );

  const loadedKeyRef = useRef<Record<DialogAgentKind, string>>({
    'claude-code': '',
    codex: '',
    pi: '',
  });
  const keyEditRevisionRef = useRef<Record<DialogAgentKind, number>>({
    'claude-code': 0,
    codex: 0,
    pi: 0,
  });
  const [keySync, setKeySync] = useState<Partial<Record<
    DialogAgentKind, Partial<Record<DialogAgentKind, boolean>> | null
  >>>({});
  const keySyncTargetsFor = useCallback((source: DialogAgentKind) => {
    const savedSource = initial?.runtimes[source];
    if (!editing || authMode !== 'apiKey' || initial?.auth?.native ||
      !keyHydrationReady || keyHydrationFailed[source] || !savedSource ||
      !rt[source].baseUrl.trim() || !rt[source].apiKey.trim() ||
      rt[source].baseUrl.trim() !== savedSource.baseUrl.trim() ||
      rt[source].modelsUrl.trim() !== (savedSource.modelsUrl ?? '').trim() ||
      rt[source].apiKey.trim() === loadedKeyRef.current[source].trim()) return [];
    return VISIBLE_AGENTS.filter(agent => {
      const saved = initial.runtimes[agent];
      return agent !== source && saved?.baseUrl.trim() &&
        !keyHydrationFailed[agent] && keyEditRevisionRef.current[agent] === 0 &&
        rt[agent].baseUrl.trim() === saved.baseUrl.trim() &&
        rt[agent].modelsUrl.trim() === (saved.modelsUrl ?? '').trim();
    });
  }, [editing, authMode, initial, keyHydrationReady, keyHydrationFailed, rt]);
  useEffect(() => {
    if (!keyHydrationReady || !Object.values(keySync).some(choice => choice === null)) return;
    setKeySync(previous => {
      const next = { ...previous };
      const claimed = new Set(VISIBLE_AGENTS.flatMap(source =>
        keySyncTargetsFor(source).filter(target => next[source]?.[target])));
      let changed = false;
      for (const source of Object.keys(previous) as DialogAgentKind[]) {
        if (next[source] !== null || !rt[source].apiKey.trim() ||
          rt[source].apiKey.trim() === loadedKeyRef.current[source].trim()) continue;
        const selected: Partial<Record<DialogAgentKind, boolean>> = {};
        for (const target of keySyncTargetsFor(source)) {
          selected[target] = !claimed.has(target) && Boolean(loadedKeyRef.current[target].trim()) &&
            loadedKeyRef.current[target].trim() === loadedKeyRef.current[source].trim();
          if (selected[target]) {
            claimed.add(target);
            for (const other of VISIBLE_AGENTS) {
              if (other !== source && next[other]?.[target]) {
                next[other] = { ...next[other], [target]: false };
              }
            }
          }
        }
        next[source] = selected;
        changed = true;
      }
      return changed ? next : previous;
    });
  }, [keySync, keySyncTargetsFor, keyHydrationReady, rt]);
  const keySyncTargets = keySync[activeTab] !== undefined ? keySyncTargetsFor(activeTab) : [];

  const savedBaselineFor = useCallback(
    (agent: DialogAgentKind): SavedProviderProbeBaseline | null => {
      if (!editing || !initial) return null;
      const rc = initial.runtimes[agent];
      if (!rc) return null;
      const firstModel = firstProviderChatModel(rc.models, catalogModels?.[agent], rc.baseUrl);
      const savedAuthMode: CustomProviderAuthMode =
        initial.auth?.method === 'oauth'
          ? 'oauth'
          : initial.auth?.method === 'none'
            ? 'none'
            : 'apiKey';
      return {
        baseUrl: rc.baseUrl,
        requestPath: agent === 'pi' ? '' : (rc.requestPath ?? ''),
        modelsUrl: rc.modelsUrl ?? '',
        wireProtocol: rc.wireProtocol ?? defaultWireFor(agent),
        authMode: savedAuthMode,
        apiKey: loadedKeyRef.current[agent] ?? '',
        ...(agent === 'pi'
          ? { modelPiApi: firstModel?.piApi }
          : {}),
        modelRoute: firstModel?.route,
        modelApi: firstModel?.api,
        catalogPresetId: rc.catalogPresetId,
        headers:
          rc.headers && Object.keys(rc.headers).length > 0
            ? Object.entries(rc.headers).map(([n, v]) => ({ name: n, value: v }))
            : [],
      };
    },
    [editing, initial, catalogModels],
  );

  const restoreHydratedKey = useCallback(
    (agent: DialogAgentKind, draft: RuntimeFields): RuntimeFields => {
      const savedBaseline = savedBaselineFor(agent);
      if (!savedBaseline) return draft;
      if (draft.catalogPresetId === 'sub2api' && isLegacySub2apiCatalog(savedBaseline) &&
        (!draft.modelsUrl || draft.modelsUrl === savedBaseline.modelsUrl)) {
        draft = { ...draft, modelsUrl: draft.baseUrl.trim() === savedBaseline.baseUrl.trim() ? savedBaseline.modelsUrl : '' };
      }
      return restoreHydratedApiKey(
        draft,
        { ...savedBaseline, apiKey: loadedKeyRef.current[agent] },
        authModeRef.current,
        keyEditRevisionRef.current[agent],
      );
    },
    [savedBaselineFor],
  );

  const changeAuthMode = useCallback(
    (mode: CustomProviderAuthMode) => {
      setAuthMode(mode);
      if (mode !== 'apiKey') return;
      setRtSynced(
        (prev) =>
          Object.fromEntries(
            AGENTS.map((agent) => [agent, restoreHydratedKey(agent, prev[agent])]),
          ) as Record<DialogAgentKind, RuntimeFields>,
      );
    },
    [restoreHydratedKey, setRtSynced],
  );

  useEffect(() => {
    let cancelled = false;
    void api
      .listProviderPresets()
      .then((r) => {
        if (!cancelled) setPresets(sortPresetsForRegion(r.presets, CURRENT_CINDY_REGION));
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [editing]);

  const applyPreset = useCallback(
    (p: ProviderPreset) => {
      setAppliedPreset(p.id);
      setName(presetDisplayName(p, i18n.language));
      setAuthMode(p.authMethod ?? 'apiKey');
      setRtSynced((prev) => {
        const next = { ...prev };
        for (const a of AGENTS) {
          const rc = p.runtimes[a];
          if (!isConfiguredPresetRuntime(a, rc)) {
            next[a] = emptyRuntime(a);
            continue;
          }
          next[a] = {
            baseUrl: rc.baseUrl,
            modelRouteBaseUrl: rc.baseUrl,
            requestPath: a === 'pi' ? '' : (rc.requestPath ?? ''),
            apiKey: prev[a].apiKey,
            wireProtocol: rc.wireProtocol ?? defaultWireFor(a),
            models: rc.models.length
              ? rc.models.map((m) => ({
                  id: m.id,
                  name: m.name,
                  discoveredMetadata: {},
                  ...(m.mode ? { mode: m.mode } : {}),
                  ...(m.modalities ? { modalities: { input: [...m.modalities.input], output: [...m.modalities.output] } } : {}),
                  ...(m.officialDocs ? { officialDocs: m.officialDocs } : {}),
                  ...(m.interfaceId ? { interfaceId: m.interfaceId } : {}),
                  ...(m.api ? { api: m.api } : {}),
                  ...(m.piApi ? { piApi: m.piApi } : {}),
                  ...(m.route ? { route: m.route } : {}),
                }))
              : [{ id: '', name: '' }],
            headers:
              rc.headers && Object.keys(rc.headers).length > 0
                ? Object.entries(rc.headers).map(([n, v]) => ({ name: n, value: v }))
                : [{ name: '', value: '' }],
            modelsUrl: rc.modelsUrl ?? '',
            piCatalogProviderId: rc.piCatalogProviderId,
            catalogPresetId: p.id,
            supportsImageGeneration: a === 'codex' && rc.supportsImageGeneration === true,
          };
        }
        return next;
      });
      setTest({ 'claude-code': IDLE_TEST, codex: IDLE_TEST, pi: IDLE_TEST });
      const first = configuredPresetAgents(p)[0];
      if (first) setActiveTab(first);
      setFieldError(null);
    },
    [i18n.language, setRtSynced],
  );

  const [detection, setDetection] = useState<{ signature: string; preset?: ProviderPreset; pending?: boolean; ambiguous?: boolean; code?: string } | null>(null);
  const discoveryCache = useRef(new Map<DialogAgentKind, { signature: string; promise: Promise<DetectionCatalog> }>(
    draft?.catalog ? [[draft.agent, { signature: `${draft.agent}:${providerModelFetchRequestSignature(rt[draft.agent], authMode)}`,
      promise: Promise.resolve(draft.catalog) }]] : [],
  ));
  const detectionSignature = `${activeTab}:${providerModelFetchRequestSignature(rt[activeTab], authMode)}`;
  const detectionContext = useRef({ name, activeTab, onDetected, signature: detectionSignature });
  const previousDetectionSignatures = useRef(new Map<DialogAgentKind, string>());
  detectionContext.current = { name, activeTab, onDetected, signature: detectionSignature };

  const enterDetectedProvider = useCallback((preset: ProviderPreset) => {
    if (savingRef.current || childLayerRef.current || runtimeFillRef.current || connectionTestRef.current) return;
    const context = detectionContext.current;
    const sourceAgent = context.activeTab;
    const fields = rtRef.current[sourceAgent];
    const agent = preset.runtimes[sourceAgent] ? sourceAgent : AGENTS.find(a =>
      preset.runtimes[a] && followsDefaultConnection(a, rtRef.current[a], fields));
    if (!agent) return;
    const runtimes: CustomProviderConfig['runtimes'] = {};
    const keys: Partial<Record<AgentKind, string>> = {};
    for (const a of AGENTS) {
      const value = rtRef.current[a];
      if (!value.baseUrl.trim()) continue;
      const inherits = followsDefaultConnection(a, value, fields);
      if (!preset.runtimes[a] && inherits) continue;
      keys[a] = value.apiKey;
      runtimes[a] = { baseUrl: value.baseUrl.trim(), models: value.models.filter(m => m.id.trim()),
        wireProtocol: customProviderWireProtocolForSave(a, value.wireProtocol, defaultWireFor(a)),
        headers: Object.fromEntries(value.headers.filter(h => h.name.trim()).map(h => [h.name.trim(), h.value])),
        ...(value.requestPath ? { requestPath: value.requestPath } : {}),
        ...(value.modelsUrl.trim() ? { modelsUrl: value.modelsUrl.trim() } : {}),
        ...(value.catalogPresetId ? { catalogPresetId: value.catalogPresetId } : {}),
        ...(value.piCatalogProviderId ? { piCatalogProviderId: value.piCatalogProviderId } : {}),
        ...(value.imageApi ? { imageApi: value.imageApi } : {}),
        ...(value.videoApi ? { videoApi: value.videoApi } : {}),
        ...(a === 'codex' && value.supportsImageGeneration && canRuntimeUseNativeImageGeneration(value) ? { supportsImageGeneration: true } : {}),
      };
    }
    const bound: ProviderPreset = { ...preset, authMethod: authModeRef.current === 'none' ? 'none' : 'apiKey',
      runtimes: Object.fromEntries(AGENTS.flatMap(a => {
        const runtime = preset.runtimes[a];
        if (!runtime) return [];
        const value = rtRef.current[a];
        const independent = a !== sourceAgent && !followsDefaultConnection(a, value, fields);
        if (independent) return [];
        return [[a, { ...runtime,
          headers: { ...runtime.headers, ...runtimes[a]?.headers },
          ...(value.requestPath ? { requestPath: value.requestPath } : {}),
          ...(value.modelsUrl.trim() ? { modelsUrl: value.modelsUrl.trim() } : {}),
          ...(runtimes[a]?.supportsImageGeneration ? { supportsImageGeneration: true } : {}),
          ...(value.wireProtocol !== defaultWireFor(a) || runtimes[a]?.supportsImageGeneration ? { wireProtocol: value.wireProtocol } : {}),
        }]];
      })),
    };
    const cache = discoveryCache.current.get(sourceAgent);
    void (cache?.signature === context.signature ? cache.promise : Promise.resolve(undefined)).then(catalog => {
      if (detectionContext.current.signature !== context.signature || savingRef.current || childLayerRef.current || runtimeFillRef.current) return;
      context.onDetected?.({ preset: bound, agent, apiKey: fields.apiKey, keys, catalog,
        config: { id: 'draft', name: context.name, auth: { method: bound.authMethod ?? 'apiKey' }, runtimes } });
    });
  }, []);

  useEffect(() => {
    if (editing || !onDetected || authMode === 'oauth' || saving || !dialog.open) return;
    let live = true;
    const requestId = `detect-${Date.now()}-${++detectionRequestSequence}`;
    const agent = activeTab;
    const fields = rt[agent];
    const signature = detectionSignature;
    const previousSignature = previousDetectionSignatures.current.get(agent);
    previousDetectionSignatures.current.set(agent, signature);
    if (previousSignature && previousSignature !== signature) {
      setRtSynced(prev => ({ ...prev, [agent]: { ...prev[agent], models: prev[agent].models.map(model => {
        const { discoveredMetadata: _metadata, discoveredCost: _cost,
          discoveredSource: _source, discoverySnapshotId: _snapshot, ...userFields } = model;
        return userFields;
      }) } }));
    }
    setDetection(null);
    const cacheBeforeDelay = discoveryCache.current.get(agent);
    const timer = setTimeout(() => {
      if (modelFetchInFlightRef.current || !fields.baseUrl.trim() || !areProviderRequestUrlsAllowed(authMode, fields.baseUrl)) return;
      if (draft?.catalog && discoveryCache.current.get(agent)?.signature === signature) {
        setDetection({ signature });
        return;
      }
      setDetection({ signature, pending: true });
      const all = [...presets, ...Object.values(OFFICIAL_API_PRESETS).filter(p => !presets.some(existing => existing.id === p.id))];
      const official = matchOfficialProviders(fields.baseUrl.trim(), all);
      const headers = Object.fromEntries(fields.headers.filter(h => h.name.trim()).map(h => [h.name.trim(), h.value]));
      const spec = { agent, baseUrl: fields.baseUrl.trim(), apiKey: fields.apiKey.trim() || null,
        authMethod: authMode, headers, wireProtocol: fields.wireProtocol };
      const work = (async () => {
        if (official.length) {
          const preset = official.length === 1 ? bindAddPageProvider(official[0], spec.baseUrl) : undefined;
          if (!preset) return { preset, ambiguous: official.length > 1, catalog: undefined };
          const fetchAgent = preset.runtimes[agent] ? agent : AGENTS.find(a =>
            preset.runtimes[a] && followsDefaultConnection(a, rtRef.current[a], fields));
          if (!fetchAgent) return { preset: undefined, catalog: undefined };
          const runtime = preset.runtimes[fetchAgent]!;
          const cached = discoveryCache.current.get(agent);
          if (preset.id === 'google-vertex' && fetchAgent === agent && fields.wireProtocol === 'google-generative-ai' &&
              cached !== cacheBeforeDelay && cached?.signature === signature) {
            return { preset, catalog: await cached.promise };
          }
          const catalog = await api.fetchProviderModels({ ...spec, agent: fetchAgent,
            allowEmpty: true, redirect: 'error',
            baseUrl: runtime.baseUrl, modelsUrl: fields.modelsUrl.trim() || runtime.modelsUrl, wireProtocol: runtime.wireProtocol ?? defaultWireFor(fetchAgent),
            headers: { ...runtime.headers, ...headers } });
          return { preset, catalog };
        }
        const result = await api.detectProvider?.({ ...spec, requestId });
        const preset = result?.candidates.length === 1 ? all.find(p => p.id === result.candidates[0]) : undefined;
        return { preset: preset && bindAddPageProvider(preset, spec.baseUrl), catalog: result?.catalog, ambiguous: result?.reason === 'conflict' };
      })().catch(() => ({ preset: undefined, catalog: undefined, ambiguous: false }));
      discoveryCache.current.set(agent, { signature, promise: work.then(r => r.catalog ?? { ok: false }) });
      void work.then(({ preset, catalog, ambiguous }) => {
        if (!live || detectionContext.current.signature !== signature) return;
        if (catalog?.ok && catalog.models) {
          const requestSig = providerModelFetchRequestSignature(fields, authMode);
          setModelFetchSummary(previous => previous[agent]?.signature === requestSig ? previous : {
            ...previous,
            [agent]: { signature: requestSig, status: 'success', count: new Set(catalog.models!.map(model => model.id)).size },
          });
          setRtSynced(prev => ({ ...prev, [agent]: { ...prev[agent], models: [
            ...prev[agent].models.filter(m => m.id.trim()).map(model => {
              const fresh = catalog.models!.find(m => m.id === model.id);
              return fresh ? { ...model,
                discoveredMetadata: fresh.nativeApiInferred
                  ? mergeDiscoveredModelMetadata({ nativeApi: model.discoveredMetadata?.nativeApi },
                    fresh.discoveredMetadata ?? {}, { openRouterCatalog: false, nativeApiInferred: true })
                  : fresh.discoveredMetadata ?? { contextWindow: fresh.contextWindow },
                discoveredCost: fresh.discoveredCost,
                discoveredSource: fresh.discoveredSource,
                discoverySnapshotId: fresh.discoverySnapshotId,
                opaqueModelId: fresh.opaqueModelId || model.opaqueModelId,
              } : model;
            }),
          ] } }));
        }
        if (preset && !AGENTS.some(a => preset!.runtimes[a] &&
            (a === agent || followsDefaultConnection(a, rtRef.current[a], rtRef.current[agent])))) preset = undefined;
        setDetection({ signature, preset, ambiguous, code: catalog && !catalog.ok ? (catalog.code ?? 'UNKNOWN') : undefined });
      });
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
      void api.detectProvider?.({ requestId, cancel: true }).catch(() => undefined);
    };
  }, [detectionSignature, presets, editing, authMode, saving, dialog.open, !!onDetected, setRtSynced]);

  useEffect(() => {
    if (!editing || !initial) {
      setKeyHydrationReady(true);
      return;
    }
    let cancelled = false;
    setKeyHydrationReady(false);
    setKeyHydrationFailed({ 'claude-code': false, codex: false, pi: false });
    const revisionAtStart = { ...keyEditRevisionRef.current };
    void (async () => {
      const nextHas: Record<DialogAgentKind, boolean> = {
        'claude-code': false,
        codex: false,
        pi: false,
      };
      const fetched: Partial<Record<DialogAgentKind, string>> = {};
      const failed: Record<DialogAgentKind, boolean> = {
        'claude-code': false,
        codex: false,
        pi: false,
      };
      for (const a of AGENTS) {
        if (!initial.runtimes[a]) continue;
        let k: string | null = null;
        try {
          k = await api.readCustomProviderKey(initial.id, a);
        } catch {
          failed[a] = true;
        }
        if (k) {
          nextHas[a] = true;
          fetched[a] = k;
        }
      }
      if (cancelled) return;
      setHasKey(nextHas);
      for (const a of AGENTS) loadedKeyRef.current[a] = fetched[a] ?? '';
      setRtSynced((prev) =>
        mergeHydratedRuntimeKeys(
          prev,
          fetched,
          Object.fromEntries(
            AGENTS.flatMap((agent) => {
              const baseline = savedBaselineFor(agent);
              return baseline
                ? [[agent, { baseUrl: baseline.baseUrl, modelsUrl: baseline.modelsUrl }] as const]
                : [];
            }),
          ),
          revisionAtStart,
          keyEditRevisionRef.current,
        ),
      );
      setKeyHydrationFailed(failed);
      setKeyHydrationReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [editing, initial, savedBaselineFor]);

  const patch = useCallback(
    (agent: DialogAgentKind, fn: (f: RuntimeFields) => RuntimeFields) => {
      setRtSynced((prev) => {
        const current = prev[agent];
        const next = restoreHydratedKey(agent, fn(current));
        const endpointChanged =
          current.baseUrl.trim() !== next.baseUrl.trim() ||
          current.modelsUrl.trim() !== next.modelsUrl.trim();
        return {
          ...prev,
          [agent]:
            endpointChanged &&
            keyEditRevisionRef.current[agent] === 0 &&
            next.apiKey === current.apiKey
              ? { ...next, apiKey: '' }
              : next,
        };
      });
      setTest((prev) => ({ ...prev, [agent]: IDLE_TEST }));
    },
    [restoreHydratedKey, setRtSynced],
  );

  const openRuntimeFill = useCallback(() => {
    if (modelFetchInFlightRef.current || picker) {
      toast.info(t('settings.providers.custom.runtimeFill.modelsBusy'));
      return;
    }
    const source = activeTab;
    const usesApiKey = authModeRef.current === 'apiKey';
    if (usesApiKey && !keyHydrationReady) {
      toast.info(t('settings.providers.custom.runtimeFill.loadingKeys'));
      return;
    }
    if (usesApiKey && AGENTS.some((agent) => keyHydrationFailed[agent])) {
      toast.info(t('settings.providers.custom.runtimeFill.keysUnavailable'));
      return;
    }
    const includeApiKey = usesApiKey;

    const oauthPiUnavailable = authModeRef.current === 'oauth' && source !== 'pi';
    const sourceFields = rtRef.current[source];
    const sourceDraft = cloneRuntimeFillDraft({
      ...sourceFields,
      models: modelsAfterProviderEndpointEdit(
        sourceFields.models, sourceFields.modelRouteBaseUrl, sourceFields.baseUrl,
      ),
    });
    const allTargets = runtimeFillTargetAgents(source, {
      includePi: authModeRef.current !== 'oauth',
    }).map((agent) => ({
      agent,
      draft: cloneRuntimeFillDraft(rtRef.current[agent]),
      diffs: buildRuntimeFillDiffs(sourceDraft, rtRef.current[agent], {
        includeApiKey,
        sourceAgent: source,
        targetAgent: agent,
      }),
    }));
    if (!allTargets.some((target) => target.diffs.length > 0)) {
      toast.info(t('settings.providers.custom.runtimeFill.nothingToFill'));
      return;
    }
    const targets = allTargets.filter((target) =>
      target.diffs.some((diff) => diff.targetState !== 'same'),
    );
    if (targets.length === 0) {
      toast.info(t('settings.providers.custom.runtimeFill.alreadySame'));
      return;
    }
    if (
      !targets.some((target) =>
        target.diffs.some(
          (diff) => diff.targetState === 'empty' || diff.targetState === 'conflict',
        ),
      )
    ) {
      toast.info(t('settings.providers.custom.runtimeFill.noCompatibleFields'));
      return;
    }

    const selected: Partial<Record<DialogAgentKind, RuntimeFillField[]>> = {};
    for (const target of targets) {
      selected[target.agent] = normalizeRuntimeFillSelection(
        target.diffs
          .filter((diff) => diff.targetState === 'empty' || diff.targetState === 'conflict')
          .map((diff) => diff.field),
        target.diffs,
      );
    }
    childLayerRef.current = null;
    setChildLayer(null);
    setRuntimeFill({
      source,
      sourceDraft,
      includeApiKey,
      oauthPiUnavailable,
      stage: 'review',
      targets,
      selected,
    });
  }, [activeTab, keyHydrationFailed, keyHydrationReady, picker, t]);

  const applyRuntimeFill = useCallback(() => {
    if (!runtimeFill) return;
    const changedTargets = runtimeFill.targets.filter(
      (target) => (runtimeFill.selected[target.agent]?.length ?? 0) > 0,
    );
    if (changedTargets.length === 0) return;

    const freshTargets = runtimeFill.targets.map((target) => {
      const draft = cloneRuntimeFillDraft(rtRef.current[target.agent]);
      return {
        ...target,
        draft,
        diffs: buildRuntimeFillDiffs(runtimeFill.sourceDraft, draft, {
          includeApiKey: runtimeFill.includeApiKey,
          sourceAgent: runtimeFill.source,
          targetAgent: target.agent,
        }),
      };
    });
    const hasUnreviewedConflict = freshTargets.some((target) => {
      const previous = runtimeFill.targets.find((candidate) => candidate.agent === target.agent);
      const selectedFields = runtimeFill.selected[target.agent] ?? [];
      return (
        runtimeFillHasUnreviewedConflict(previous?.diffs ?? [], target.diffs, selectedFields) ||
        (previous != null &&
          runtimeFillSelectedTargetChanged(
            previous.draft,
            target.draft,
            selectedFields,
            target.agent,
          ))
      );
    });
    if (hasUnreviewedConflict) {
      setRuntimeFill((prev) =>
        prev ? { ...prev, stage: 'confirm', targets: freshTargets } : prev,
      );
      return;
    }

    for (const target of changedTargets) {
      if (runtimeFill.selected[target.agent]?.includes('apiKey')) {
        keyEditRevisionRef.current[target.agent] += 1;
      }
    }
    setRtSynced((prev) => {
      const next = { ...prev };
      for (const target of changedTargets) {
        const selectedFields = runtimeFill.selected[target.agent] ?? [];
        const filled = applyRuntimeFillFields(
          prev[target.agent],
          runtimeFill.sourceDraft,
          selectedFields,
          { sourceAgent: runtimeFill.source, targetAgent: target.agent },
        );
        const endpointChanged = runtimeFillEndpointUrlsChanged(prev[target.agent], filled);
        const endpointSafeFilled =
          endpointChanged &&
          !selectedFields.includes('apiKey') &&
          keyEditRevisionRef.current[target.agent] === 0
            ? { ...filled, apiKey: '' }
            : filled;
        const restored = restoreHydratedKey(target.agent, {
          ...prev[target.agent],
          ...endpointSafeFilled,
          ...(selectedFields.includes('models')
            ? { modelRouteBaseUrl: runtimeFill.sourceDraft.baseUrl }
            : {}),
        });
        next[target.agent] = restored;
      }
      return next;
    });
    setTest((prev) => {
      const next = { ...prev };
      for (const target of changedTargets) next[target.agent] = IDLE_TEST;
      return next;
    });
    toast.success(
      t('settings.providers.custom.runtimeFill.filledToast', {
        targets: new Intl.ListFormat(i18n.language, {
          style: 'short',
          type: 'conjunction',
        }).format(changedTargets.map((target) => t(TAB_META[target.agent].labelKey))),
      }),
    );
    setRuntimeFill(null);
  }, [i18n.language, restoreHydratedKey, runtimeFill, setRtSynced, t]);

  const continueRuntimeFill = useCallback(() => {
    if (!runtimeFill) return;
    const hasOverwrite = runtimeFill.targets.some((target) =>
      target.diffs.some(
        (diff) =>
          diff.targetState === 'conflict' &&
          (runtimeFill.selected[target.agent]?.includes(diff.field) ?? false),
      ),
    );
    if (hasOverwrite) setRuntimeFill((prev) => (prev ? { ...prev, stage: 'confirm' } : prev));
    else applyRuntimeFill();
  }, [applyRuntimeFill, runtimeFill]);

  const toggleRuntimeFillField = useCallback((agent: DialogAgentKind, field: RuntimeFillField) => {
    setRuntimeFill((prev) => {
      if (!prev) return prev;
      const target = prev.targets.find((candidate) => candidate.agent === agent);
      if (!target) return prev;
      const current = prev.selected[agent] ?? [];
      const toggledFields = runtimeFillFieldsForToggle(field, target.diffs);
      const allSelected = toggledFields.every((candidate) => current.includes(candidate));
      const nextFields = allSelected
        ? current.filter((candidate) => !toggledFields.includes(candidate))
        : normalizeRuntimeFillSelection([...current, ...toggledFields], target.diffs);
      return { ...prev, selected: { ...prev.selected, [agent]: nextFields } };
    });
  }, []);

  const changeWireProtocol = useCallback(
    (agent: DialogAgentKind, wireProtocol: ProviderWireProtocol) => {
      setRtSynced((prev) => prev[agent].catalogPresetId || prev[agent].wireProtocol === wireProtocol ? prev : ({
        ...prev,
        [agent]: {
          ...prev[agent],
          wireProtocol,
          requestPath: '',
        },
      }));
      setTest((prev) => ({ ...prev, [agent]: IDLE_TEST }));
    },
    [setRtSynced],
  );

  const f = rt[activeTab];
  const detectedVertex = detection?.signature === detectionSignature && detection.preset?.id === 'google-vertex'
    ? detection.preset.runtimes[activeTab] : undefined;
  const imageModels = [...new Set(VISIBLE_AGENTS.flatMap(agent => rt[agent].models
    .filter(model => model.id.trim() && isChatEligible({ id: model.id, mode: model.mode ?? model.discoveredMetadata?.mode }))
    .map(model => model.id.trim())))];
  const mediaOnly = f.models.some(model => model.id.trim()) && !firstProviderChatModel(f.models, catalogModels?.[activeTab], f.baseUrl);
  const boundPreset = presets.find(preset => preset.id === f.catalogPresetId);
  const templateBound = Boolean(f.catalogPresetId);
  const endpointTemplate = boundPreset?.runtimes[activeTab]?.baseUrl;
  const fixedTemplateEndpoint = activeTab !== 'pi' && templateBound && !endpointTemplate?.includes('{');
  const displayedBaseUrl = fixedTemplateEndpoint && f.catalogPresetId === 'google-gemini-api'
    ? resolveProviderConnectionProbeRoute(activeTab, f, presets)?.baseUrl ?? f.baseUrl : f.baseUrl;
  const realtimeBaseUrl = authMode === 'apiKey' ? URL.parse(displayedBaseUrl) : null;
  const showRealtimeHttpsHint = realtimeBaseUrl?.protocol === 'http:' &&
    !realtimeBaseUrl.username && !realtimeBaseUrl.password && !realtimeBaseUrl.search && !realtimeBaseUrl.hash &&
    !isLoopbackProviderUrl(displayedBaseUrl) &&
    f.models.some(model => model.id.trim() && !model.missingUpstream && isRealtimeModel(model));
  const canShowImageGenerationAdvanced =
    activeTab === 'codex' && canRuntimeUseNativeImageGeneration(f);
  useEffect(() => {
    if (canShowImageGenerationAdvanced && showImageGenerationAdvanced) return;
    resetImageGenerationHelp();
  }, [canShowImageGenerationAdvanced, resetImageGenerationHelp, showImageGenerationAdvanced]);

  const matchesEndpointTemplate = useCallback((agent: DialogAgentKind, fields: RuntimeFields) => {
    const template = presets.find(preset => preset.id === fields.catalogPresetId)?.runtimes[agent]?.baseUrl;
    return !template?.includes('{') || providerEndpointBindings(template, fields.baseUrl.trim()) !== null;
  }, [presets]);

  const connectionTestRef = useRef<{ id: string; agent: DialogAgentKind; signature: string } | null>(null);
  const connectionSignature = providerConnectionTestRequestSignature(runtimeProbeFields(activeTab, rt[activeTab], catalogModels?.[activeTab]), authMode);
  const cancelConnectionTest = useCallback(() => {
    const current = connectionTestRef.current;
    if (!current) return;
    connectionTestRef.current = null;
    void api.testProviderConnection({ kind: 'cancel', requestId: current.id }).catch(() => undefined);
  }, []);
  useLayoutEffect(() => {
    const current = connectionTestRef.current;
    if (current && (!dialog.open || current.agent !== activeTab || current.signature !== connectionSignature)) {
      cancelConnectionTest();
      setTest(previous => ({ ...previous, [current.agent]: IDLE_TEST }));
    }
  }, [activeTab, connectionSignature, dialog.open, cancelConnectionTest]);
  useEffect(() => () => cancelConnectionTest(), [cancelConnectionTest]);

  const handleTest = useCallback(async () => {
    if (connectionTestRef.current || modelFetchInFlightRef.current || picker) return;
    const agent = activeTab;
    const rf = rt[agent];
    const probeFields = runtimeProbeFields(agent, rf, catalogModels?.[agent]);
    const defaultBaseUrl = rf.baseUrl.trim();
    const firstModelConfig = firstProviderChatModel(rf.models, catalogModels?.[agent], rf.baseUrl);
    const firstModel = firstModelConfig?.id.trim();
    if (!matchesEndpointTemplate(agent, rf)) {
      toast.error(t('settings.providers.custom.errors.baseUrlInvalid'));
      return;
    }
    if (!defaultBaseUrl || !firstModel) {
      toast.error(t('settings.providers.custom.test.needFields'));
      return;
    }
    const probeRoute = resolveProviderConnectionProbeRoute(agent, probeFields, presets);
    if (!probeRoute) {
      toast.error(t('settings.providers.custom.test.unsupportedProtocol'));
      return;
    }
    const { baseUrl, wireProtocol: probeWireProtocol, requestPath: probeRequestPath } = probeRoute;
    const urlError = providerUrlErrorKey(authMode, baseUrl);
    if (urlError) {
      toast.error(t(urlError));
      return;
    }
    const headers: Record<string, string> = {};
    for (const h of rf.headers) {
      const n = h.name.trim();
      if (n) headers[n] = h.value.trim();
    }
    const requestHeaders = authMode === 'none' ? stripCredentialHeaders(headers) : headers;
    const requestSig = providerConnectionTestRequestSignature(probeFields, authMode);
    const savedBaseline = savedBaselineFor(agent);
    const reuseSavedHeaders = Boolean(
      editing &&
      initial?.id &&
      savedBaseline &&
      runtimeHasHiddenSavedHeaders(rf, initial.runtimes[agent], authMode) &&
      baseUrl.trim() === savedBaseline.baseUrl.trim() &&
      modelFetchCanReuseSavedCredentials(rf, savedBaseline, authMode),
    );
    const canSendApiKey =
      authMode !== 'apiKey' ||
      !savedBaseline ||
      canSendHydratedApiKey(
        probeFields,
        savedBaseline,
        authMode,
        keyEditRevisionRef.current[agent],
      );
    const useSaved = Boolean(
      initial?.id &&
      savedBaseline &&
      connectionTestCanUseSaved(probeFields, savedBaseline, authMode),
    );
    const originalModel = draft?.config.runtimes[agent]?.models.find(model => model.id.trim() === firstModel);
    const automatic = simpleAdding && agent === 'pi' && !rf.catalogPresetId && !rf.requestPath
      && !originalModel?.api && !originalModel?.piApi && !originalModel?.route && !firstModelConfig?.route;
    const cancellable = simpleAdding && agent === 'pi' && !rf.catalogPresetId
      && (!probeRoute.api || ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(probeRoute.api));
    const requestId = cancellable ? 'connection-' + Date.now() + '-' + (++detectionRequestSequence) : undefined;
    if (requestId) {
      connectionTestRef.current = { id: requestId, agent, signature: requestSig };
    }
    setTest((prev) => ({ ...prev, [agent]: { status: 'testing' } }));
    try {
      const result = await api.testProviderConnection(
        useSaved
          ? { kind: 'saved', providerId: initial!.id, agent }
          : {
              kind: 'adhoc',
              ...(reuseSavedHeaders ? {
                savedProviderId: initial!.id,
                ...(rf.modelsUrl.trim() ? { savedModelsUrl: rf.modelsUrl.trim() } : {}),
              } : {}),
              ...(requestId ? { requestId, ...(automatic ? { strategy: 'auto' as const } : {}) } : {}),
              spec: {
                agent,
                baseUrl,
                modelId: firstModel,
                authMethod: authMode,
                wireProtocol: probeWireProtocol,
                ...(!automatic && probeRoute.api ? { api: probeRoute.api } : {}),
                ...(rf.catalogPresetId ? { catalogPresetId: rf.catalogPresetId } : {}),
                ...(probeRequestPath ? { requestPath: probeRequestPath } : {}),
                apiKey: authMode === 'apiKey' && canSendApiKey ? rf.apiKey.trim() || null : null,
                ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
              },
            },
      );
      if (requestId && connectionTestRef.current?.id !== requestId) return;
      if (
        providerConnectionTestRequestSignature(
          runtimeProbeFields(agent, rtRef.current[agent], catalogModelsRef.current?.[agent]),
          authModeRef.current,
        ) !== requestSig
      )
        return;
      if (requestId) connectionTestRef.current = null;
      if (result.decision === 'cancelled') {
        setTest(previous => ({ ...previous, [agent]: IDLE_TEST }));
        return;
      }
      if (automatic && result.ok && result.selected) {
        const selected = result.selected;
        const api = selected.wireProtocol === 'openai-chat' ? 'openai-completions' as const : selected.wireProtocol;
        setRtSynced(previous => ({ ...previous, [agent]: { ...previous[agent],
          baseUrl: selected.baseUrl, modelRouteBaseUrl: selected.baseUrl, wireProtocol: selected.wireProtocol, requestPath: '',
          models: previous[agent].models.map(model => model.id.trim() === firstModel
            ? { ...model, api, piApi: api } : model),
        } }));
      }
      const testedModel = useSaved && agent === 'pi' && result.status === 404 && result.code === 'ENDPOINT_NOT_FOUND'
        ? (catalogModels?.pi ?? probeFields.models).find(model => model.id === result.modelId)
        : undefined;
      const savedResponsesNotFound = testedModel
        && resolvePiModelWireProtocol(testedModel, rf.wireProtocol) === 'openai-responses';
      setTest((prev) => ({
        ...prev,
        [agent]: result.ok
          ? { status: 'ok', latencyMs: result.latencyMs }
          : {
              status: 'fail',
              code: result.code ?? 'UNKNOWN',
              failureMessageKey: savedResponsesNotFound ? 'settings.providers.custom.test.responsesNotFound' : undefined,
              modelId: result.modelId ?? firstModel,
              decision: result.decision,
              attempts: result.attempts,
            },
      }));
    } catch (e) {
      if (requestId && connectionTestRef.current?.id !== requestId) return;
      if (
        providerConnectionTestRequestSignature(
          runtimeProbeFields(agent, rtRef.current[agent], catalogModelsRef.current?.[agent]),
          authModeRef.current,
        ) !== requestSig
      )
        return;
      if (requestId) connectionTestRef.current = null;
      const ipc = extractIpcError(e);
      setTest((prev) => ({ ...prev, [agent]: { status: 'fail', code: 'UNKNOWN',
        ...(useSaved ? {} : { modelId: firstModel }) } }));
      if (ipc?.message) toast.error(ipc.message);
    }
  }, [activeTab, authMode, editing, rt, t, savedBaselineFor, initial, presets, matchesEndpointTemplate, catalogModels, simpleAdding, setRtSynced, picker, draft]);

  const anyFetching = fetchingModels['claude-code'] || fetchingModels.codex || fetchingModels.pi;

  const handleFetchModels = useCallback(async () => {
    const agent = activeTab;
    const rf = rt[agent];
    if (
      modelFetchInFlightRef.current ||
      runtimeFill ||
      picker ||
      fetchingModels['claude-code'] ||
      fetchingModels.codex ||
      fetchingModels.pi
    )
      return;
    const requestSig = providerModelFetchRequestSignature(rf, authMode);
    const showFetchError = () => setModelFetchSummary((previous) => ({
      ...previous, [agent]: { signature: requestSig, status: 'error' },
    }));
    const baseUrl = rf.baseUrl.trim();
    if (!baseUrl) {
      showFetchError();
      toast.error(t('settings.providers.custom.fetch.needBaseUrl'));
      return;
    }
    const urlError = matchesEndpointTemplate(agent, rf)
      ? providerUrlErrorKey(authMode, baseUrl, rf.modelsUrl)
      : 'settings.providers.custom.errors.baseUrlInvalid';
    if (urlError) {
      showFetchError();
      toast.error(t(urlError));
      return;
    }
    const headers: Record<string, string> = {};
    for (const h of rf.headers) {
      const n = h.name.trim();
      if (n) headers[n] = h.value.trim();
    }
    const requestHeaders = authMode === 'none' ? stripCredentialHeaders(headers) : headers;
    const savedBaseline = savedBaselineFor(agent);
    const canSendApiKey =
      authMode !== 'apiKey' ||
      !savedBaseline ||
      canSendHydratedApiKey(rf, savedBaseline, authMode, keyEditRevisionRef.current[agent]);
    const reuseSaved = Boolean(
      initial?.id &&
      savedBaseline &&
      modelFetchCanReuseSavedCredentials(rf, savedBaseline, authMode),
    );
    modelFetchInFlightRef.current = true;
    setModelFetchSummary((previous) => ({
      ...previous, [agent]: { signature: requestSig, status: 'loading' },
    }));
    setFetchingModels((prev) => ({ ...prev, [agent]: true }));
    try {
      const cached = !editing ? discoveryCache.current.get(agent) : undefined;
      const identifying = !draft && (cached?.signature !== detectionSignature || detection?.pending);
      const vertex = detectedVertex?.wireProtocol === 'google-generative-ai' ||
        (simpleAdding && !rf.modelsUrl.trim() && !rf.catalogPresetId &&
          (rf.wireProtocol === 'google-generative-ai' || (identifying && rf.wireProtocol === defaultWireFor(agent))) &&
          !!vertexPublisherModelsUrl(baseUrl));
      const wireProtocol = vertex ? 'google-generative-ai' : rf.wireProtocol;
      const modelsUrl = rf.modelsUrl.trim() || detectedVertex?.modelsUrl || null;
      const cachedResult = cached?.signature === detectionSignature ? await cached.promise : undefined;
      if (providerModelFetchRequestSignature(rtRef.current[agent], authModeRef.current) !== requestSig) return;
      const result = cachedResult?.ok ? cachedResult : await api.fetchProviderModels({
        allowEmpty: !editing,
        agent,
        baseUrl,
        authMethod: authMode,
        ...(wireProtocol ? { wireProtocol } : {}),
        modelsUrl,
        ...(vertex ? { redirect: 'error' as const } : {}),
        ...(rf.catalogPresetId === 'sub2api' ? { catalogPresetId: rf.catalogPresetId } : {}),
        apiKey: authMode === 'apiKey' && canSendApiKey ? rf.apiKey.trim() || null : null,
        ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
        ...(reuseSaved ? { savedProviderId: initial!.id } : {}),
      });
      if (
        providerModelFetchRequestSignature(rtRef.current[agent], authModeRef.current) !== requestSig
      )
        return;
      if (vertex) {
        setDetection(previous => previous?.signature === detectionSignature
          ? { ...previous, code: result.ok ? undefined : result.code ?? 'UNKNOWN' } : previous);
      }
      if (result.ok && result.models) {
        if (!editing) discoveryCache.current.set(agent, { signature: `${agent}:${requestSig}`, promise: Promise.resolve(result) });
        const current = rtRef.current[agent].models
          .map((m) => ({
            id: m.id.trim(),
            name: m.name.trim(),
            mode: m.mode,
            nativeApi: m.nativeApi,
            modalities: m.modalities,
            officialDocs: m.officialDocs,
            discoveredMetadata: m.discoveredMetadata,
            discoveredCost: m.discoveredCost,
            discoveredSource: m.discoveredSource,
            discoverySnapshotId: m.discoverySnapshotId,
            opaqueModelId: m.opaqueModelId,
            nameExplicit: m.nameExplicit,
            ...(m.missingUpstream ? { missingUpstream: true as const } : {}),
            ...(m.interfaceId ? { interfaceId: m.interfaceId } : {}),
          ...(m.api ? { api: m.api } : {}),
          ...(agent === 'pi' && m.piApi ? { piApi: m.piApi } : {}),
            ...(m.route ? { route: { ...m.route } } : {}),
            ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
            ...(typeof m.defaultEnabled === 'boolean' ? { defaultEnabled: m.defaultEnabled } : {}),
            ...(m.supportsImageInput !== undefined
              ? { supportsImageInput: m.supportsImageInput }
              : {}),
            ...copyReasoningSettings(m),
          }))
          .filter((m) => m.id.length > 0);
        const glmFlashUnavailable = 'glmFlashProbe' in result && result.glmFlashProbe === 'unavailable';
        const currentById = new Map(current.map((m) => [m.id, m]));
        const fetchedIds = new Set(result.models.map((m) => m.id));
        const openRouterCatalog = !!openRouterDiscoveryCatalogUrl(
          baseUrl, rf.modelsUrl.trim() || (reuseSaved && authMode === 'oauth' ? initialOAuth?.modelsDiscoveryUrl : undefined),
        );
        const sameCatalog = reuseSaved && openRouterCatalog;
        const rows: ModelRow[] = [
          ...current
            .filter((m) => !fetchedIds.has(m.id))
            .map((m) => ({
              ...(glmFlashUnavailable ? clearGlmFlashDiscovery(m) : m),
              name: m.name || m.id,
            })),
          ...result.models.map((m) => {
            const cur = currentById.get(m.id);
            const contextWindow = cur?.contextWindow;
            return {
              id: m.id,
              name: cur?.name || m.name,
              discoveredMetadata: mergeDiscoveredModelMetadata(cur?.discoveredMetadata,
                m.discoveredMetadata ?? { contextWindow: m.contextWindow },
                { openRouterCatalog: sameCatalog, openRouterTextOnly: openRouterCatalog ? m.openRouterTextOnly : undefined,
                  nativeApiInferred: m.nativeApiInferred }),
              discoveredCost: m.discoveredCost,
              discoveredSource: m.discoveredSource,
              discoverySnapshotId: m.discoverySnapshotId,
              opaqueModelId: m.opaqueModelId || cur?.opaqueModelId,
              mode: cur?.mode,
              nativeApi: cur?.nativeApi,
              modalities: cur?.modalities,
              officialDocs: cur?.officialDocs,
              nameExplicit: cur ? (cur.nameExplicit ?? !cur.discoveredMetadata) : undefined,
              ...(cur?.interfaceId ? { interfaceId: cur.interfaceId } : {}),
              ...(cur?.api ? { api: cur.api } : {}),
              ...(agent === 'pi' && cur?.piApi ? { piApi: cur.piApi } : {}),
              ...(cur?.route ? { route: { ...cur.route } } : {}),
              ...(contextWindow !== undefined ? { contextWindow } : {}),
              ...(typeof cur?.defaultEnabled === 'boolean' ? { defaultEnabled: cur.defaultEnabled } : {}),
              ...(cur?.supportsImageInput !== undefined
                ? { supportsImageInput: cur.supportsImageInput }
                : {}),
              ...copyReasoningSettings(cur),
            };
          }),
        ];
        setModelFetchSummary((previous) => ({
          ...previous,
          [agent]: { signature: requestSig, status: 'success', count: fetchedIds.size },
        }));
        setChildLayer({
          kind: 'model-picker',
          value: { agent, models: rows, selected: new Set(currentById.keys()), query: '' },
        });
        setActiveTab(agent);
      } else {
        if ('glmFlashProbe' in result && result.glmFlashProbe === 'unavailable') {
          setRtSynced(previous => ({ ...previous, [agent]: { ...previous[agent],
            models: previous[agent].models.map(clearGlmFlashDiscovery),
          } }));
        }
        showFetchError();
        toast.error(t(vertexCatalogUnavailable({ baseUrl, modelsUrl, wireProtocol }, authMode, result.code)
          ? 'settings.providers.models.vertexCatalogUnavailable'
          : `providerError.${result.code ?? 'UNKNOWN'}`));
      }
    } catch (e) {
      if (
        providerModelFetchRequestSignature(rtRef.current[agent], authModeRef.current) !== requestSig
      )
        return;
      showFetchError();
      const ipc = extractIpcError(e);
      toast.error(ipc?.message ?? t('settings.providers.custom.fetch.failed'));
    } finally {
      modelFetchInFlightRef.current = false;
      setFetchingModels((prev) => ({ ...prev, [agent]: false }));
    }
  }, [activeTab, authMode, rt, fetchingModels, initial, initialOAuth, picker, runtimeFill, savedBaselineFor, t, matchesEndpointTemplate, setRtSynced,
    simpleAdding, draft, detectionSignature, detection?.pending, detectedVertex]);

  const applyPicker = useCallback(() => {
    if (!picker) return;
    const chosen = picker.models.filter((m) => picker.selected.has(m.id));
    const pickerIds = new Set(picker.models.map((m) => m.id));
    const previousModels = rtRef.current[picker.agent].models;
    const latestById = new Map<string, ModelRow>();
    for (const pm of previousModels) {
      const id = pm.id.trim();
      if (id && !latestById.has(id)) latestById.set(id, pm);
    }
    const merged: ModelRow[] = chosen.map((m) => {
      const latest = latestById.get(m.id);
      const contextWindow = latest?.contextWindow ?? m.contextWindow;
      const defaultEnabled = latest?.defaultEnabled ?? m.defaultEnabled;
      const supportsImageInput = latest ? latest.supportsImageInput : m.supportsImageInput;
      const interfaceId = latest ? latest.interfaceId : m.interfaceId;
      const api = latest ? latest.api : m.api;
      const piApi = latest ? latest.piApi : m.piApi;
      return {
        id: m.id,
        name: latest?.name.trim() ? latest.name.trim() : m.name,
        mode: latest ? latest.mode : m.mode,
        nativeApi: latest ? latest.nativeApi : m.nativeApi,
        modalities: latest?.modalities ?? m.modalities,
        officialDocs: latest?.officialDocs ?? m.officialDocs,
        discoveredMetadata: m.discoveredMetadata ?? latest?.discoveredMetadata,
        discoveredCost: m.discoveredCost,
        discoveredSource: m.discoveredSource,
        discoverySnapshotId: m.discoverySnapshotId,
        opaqueModelId: m.opaqueModelId || latest?.opaqueModelId,
        nameExplicit: latest?.nameExplicit ?? m.nameExplicit,
        ...(latest?.listedUpstream ? { listedUpstream: true as const } : {}),
        ...(m.missingUpstream ? { missingUpstream: true as const } : {}),
        ...(interfaceId ? { interfaceId } : {}),
        ...(api ? { api } : {}),
        ...(picker.agent === 'pi' && piApi ? { piApi } : {}),
        ...((latest?.route ?? m.route) ? { route: { ...(latest?.route ?? m.route)! } } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(typeof defaultEnabled === 'boolean' ? { defaultEnabled } : {}),
        ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
        ...copyReasoningSettings(latest ?? m),
      };
    });
    for (const m of previousModels) {
      const id = m.id.trim();
      if (id && !pickerIds.has(id) && !merged.some((r) => r.id === id)) {
        merged.push({
          id,
          name: m.name.trim() || id,
          mode: m.mode,
          nativeApi: m.nativeApi,
          modalities: m.modalities,
          officialDocs: m.officialDocs,
          discoveredMetadata: m.discoveredMetadata,
          discoveredCost: m.discoveredCost,
          discoveredSource: m.discoveredSource,
          discoverySnapshotId: m.discoverySnapshotId,
          opaqueModelId: m.opaqueModelId,
          ...(m.listedUpstream ? { listedUpstream: true as const } : {}),
          ...(m.missingUpstream ? { missingUpstream: true as const } : {}),
          nameExplicit: m.nameExplicit,
          ...(m.interfaceId ? { interfaceId: m.interfaceId } : {}),
          ...(m.api ? { api: m.api } : {}),
          ...(picker.agent === 'pi' && m.piApi ? { piApi: m.piApi } : {}),
          ...(m.route ? { route: { ...m.route } } : {}),
          ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
          ...(typeof m.defaultEnabled === 'boolean' ? { defaultEnabled: m.defaultEnabled } : {}),
          ...(m.supportsImageInput !== undefined
            ? { supportsImageInput: m.supportsImageInput }
            : {}),
          ...copyReasoningSettings(m),
        });
      }
    }
    patch(picker.agent, (x) => ({ ...x, models: merged }));
    setChildLayer((current) =>
      current?.kind === 'model-picker' && current.value === picker ? null : current,
    );
  }, [picker, patch]);

  const handleSave = useCallback(async () => {
    if (savingRef.current || connectionTestRef.current) return;
    setFieldError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      reportFieldError('name', t('settings.providers.custom.errors.nameRequired'));
      return;
    }
    if (initial?.auth?.native) {
      setSaving(true);
      try {
        await api.updateCustomProvider({ ...initial, name: trimmedName }, {});
        onSaved();
      } catch { toast.error(t('settings.providers.custom.toast.saveFailed')); }
      finally { setSaving(false); }
      return;
    }
    if (editing && authMode === 'apiKey' && !keyHydrationReady) {
      toast.info(t('settings.providers.custom.runtimeFill.loadingKeys'));
      return;
    }
    if (editing && authMode === 'apiKey') {
      const failedEndpointEdit = VISIBLE_AGENTS.find((agent) => {
        if (!keyHydrationFailed[agent]) return false;
        const baseline = savedBaselineFor(agent);
        const draft = rt[agent];
        return (
          baseline != null &&
          (draft.baseUrl.trim() !== baseline.baseUrl.trim() ||
            draft.modelsUrl.trim() !== baseline.modelsUrl.trim())
        );
      });
      if (failedEndpointEdit) {
        setActiveTab(failedEndpointEdit);
        toast.error(t('settings.providers.custom.runtimeFill.keysUnavailable'));
        return;
      }
    }
    const runtimes: CustomProviderConfig['runtimes'] = {};
    const keys: RuntimeKeys = {};
    const mergeExistingHeaderAgents: AgentKind[] = [];
    for (const a of VISIBLE_AGENTS) {
      const rf = rt[a];
      if (simpleAdding && activeTab === 'pi' && !rt.pi.catalogPresetId && a !== 'pi'
        && (!draft?.config.runtimes[a] || followsDefaultConnection(a, rf, rt.pi))) continue;
      if (!rf.baseUrl.trim()) {
        if (
          runtimeHasUnsavedProtocolChoice(
            a,
            rf,
            Boolean(initial?.runtimes[a]?.baseUrl.trim()),
          )
        ) {
          setActiveTab(a);
          reportFieldError(`${a}:baseUrl`, t('settings.providers.custom.errors.baseUrlRequired'));
          return;
        }
        continue;
      }
      try {
        const u = new URL(rf.baseUrl.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          setActiveTab(a);
          reportFieldError(`${a}:baseUrl`, t('settings.providers.custom.errors.baseUrlInvalid'));
          return;
        }
      } catch {
        setActiveTab(a);
        reportFieldError(`${a}:baseUrl`, t('settings.providers.custom.errors.baseUrlInvalid'));
        return;
      }
      const urlError = providerUrlErrorKey(authMode, rf.baseUrl, rf.modelsUrl);
      if (urlError) {
        setActiveTab(a);
        reportFieldError(`${a}:baseUrl`, t(urlError));
        return;
      }
      if (!matchesEndpointTemplate(a, rf)) {
        setActiveTab(a);
        reportFieldError(`${a}:baseUrl`, t('settings.providers.custom.errors.baseUrlInvalid'));
        return;
      }
      const models = modelsAfterProviderEndpointEdit(rf.models, rf.modelRouteBaseUrl, rf.baseUrl)
        .map((m) => ({
          ...pickModelMetadata(m),
          ...(m.supportsUltrafastMode !== undefined ? { supportsUltrafastMode: m.supportsUltrafastMode } : {}),
          ...(m.thinkingToggle !== undefined ? { thinkingToggle: m.thinkingToggle } : {}),
          id: m.id.trim(),
          name: m.name.trim(),
          mode: m.mode,
          nativeApi: m.nativeApi,
          modalities: m.modalities,
          officialDocs: m.officialDocs,
          discoveredMetadata: m.discoveredMetadata,
          discoveredCost: m.discoveredCost,
          discoveredSource: m.discoveredSource,
          discoverySnapshotId: m.discoverySnapshotId,
          opaqueModelId: m.opaqueModelId,
          nameExplicit: m.nameExplicit,
          ...(m.listedUpstream ? { listedUpstream: true as const } : {}),
          ...(m.missingUpstream ? { missingUpstream: true as const } : {}),
          ...(m.interfaceId ? { interfaceId: m.interfaceId } : {}),
          ...(m.api ? { api: m.api } : {}),
          ...(a === 'pi' && m.piApi ? { piApi: m.piApi } : {}),
          ...(m.route ? { route: { ...m.route } } : {}),
          ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
          ...(typeof m.defaultEnabled === 'boolean' ? { defaultEnabled: m.defaultEnabled } : {}),
          ...(m.supportsImageInput !== undefined
            ? { supportsImageInput: m.supportsImageInput }
            : {}),
          ...copyReasoningSettings(m),
        }))
        .filter((m) => m.id && m.name);
      const requestPath = a === 'pi' ? '' : rf.requestPath.trim();
      if (requestPath && !isProviderRequestPath(requestPath)) {
        setActiveTab(a);
        reportFieldError(
          `${a}:requestPath`,
          t('settings.providers.custom.errors.requestPathInvalid'),
        );
        return;
      }
      if (models.length === 0 && authMode !== 'oauth') {
        setManualOpen(true);
        setActiveTab(a);
        reportFieldError(
          `${a}:manualModel`,
          t('settings.providers.custom.errors.modelRequired'),
        );
        return;
      }
      const headers: Record<string, string> = {};
      for (const h of rf.headers) {
        const n = h.name.trim();
        if (n) headers[n] = h.value.trim();
      }
      const savedHeaders = authMode === 'none' ? stripCredentialHeaders(headers) : headers;
      const defaultProtocol = defaultWireFor(a);
      const savedWireProtocol = customProviderWireProtocolForSave(
        a,
        rf.wireProtocol,
        defaultProtocol,
      );
      const endpointTemplate = presets.find(preset => preset.id === rf.catalogPresetId)?.runtimes[a]?.baseUrl;
      const typedBaseUrl = rf.baseUrl.trim();
      const baseUrl = endpointTemplate?.includes('{')
        ? canonicalProviderEndpoint(endpointTemplate, typedBaseUrl) ?? typedBaseUrl
        : typedBaseUrl;
      const savedRuntime = initial?.runtimes[a];
      const endpointUnchanged =
        savedRuntime != null &&
        baseUrl === savedRuntime.baseUrl.trim() &&
        rf.modelsUrl.trim() === (savedRuntime.modelsUrl ?? '').trim();
      if (
        editing &&
        runtimeHasHiddenSavedHeaders(rf, savedRuntime, authMode) &&
        endpointUnchanged &&
        Object.keys(savedHeaders).length > 0
      ) {
        mergeExistingHeaderAgents.push(a);
      }
      const savedClaude = initial?.runtimes['claude-code'];
      runtimes[a] = {
        baseUrl,
        ...(a === 'claude-code' && rf.wireProtocol === 'anthropic-messages' && savedClaude?.supportsDeferredTools === true &&
          savedClaude.baseUrl === baseUrl && (savedClaude.requestPath ?? '') === (requestPath ?? '')
          ? { supportsDeferredTools: true } : {}),
        ...(rf.catalogPresetId ? { catalogPresetId: rf.catalogPresetId } : {}),
        ...(requestPath ? { requestPath } : {}),
        ...(savedWireProtocol ? { wireProtocol: savedWireProtocol } : {}),
        ...(a === 'codex' && rf.supportsImageGeneration && canRuntimeUseNativeImageGeneration(rf)
          ? { supportsImageGeneration: true }
          : {}),
        ...(rf.imageApi ? { imageApi: rf.imageApi } : {}),
        ...(rf.videoApi ? { videoApi: rf.videoApi } : {}),
        models,
        ...(Object.keys(savedHeaders).length > 0 ? { headers: savedHeaders } : {}),
        ...(rf.modelsUrl.trim() ? { modelsUrl: rf.modelsUrl.trim() } : {}),
        ...(a === 'pi' && rf.piCatalogProviderId
          ? { piCatalogProviderId: rf.piCatalogProviderId }
          : {}),
      };
      if (a === 'pi' && initial?.runtimes.pi?.piCatalogProviderId) {
        const savedPiCatalogProviderId = piCatalogProviderIdAfterRouteEdit(
          a,
          initial.runtimes.pi,
          runtimes.pi!,
        );
        if (savedPiCatalogProviderId) {
          runtimes.pi!.piCatalogProviderId = savedPiCatalogProviderId;
        } else {
          delete runtimes.pi!.piCatalogProviderId;
        }
      }
      if (
        authMode === 'apiKey' &&
        rf.apiKey.trim() &&
        (!editing || keyEditRevisionRef.current[a] > 0)
      ) {
        keys[a] = rf.apiKey.trim();
      }
    }
    if (Object.keys(runtimes).length === 0) {
      reportFieldError(
        `${activeTab}:baseUrl`,
        t('settings.providers.custom.errors.runtimeRequired'),
      );
      return;
    }
    for (const source of VISIBLE_AGENTS) for (const agent of keySyncTargetsFor(source)) {
      if (runtimes[source] && runtimes[agent] && keySync[source]?.[agent]) {
        keys[agent] = rt[source].apiKey.trim();
      }
    }
    let auth: CustomProviderConfig['auth'];
    if (authMode === 'oauth') {
      const tokenUrl = oauthFields.tokenUrl.trim();
      const clientId = oauthFields.clientId.trim();
      const scopes = oauthFields.scopes.trim();
      const httpsOk = (u: string) => {
        try {
          const url = new URL(u);
          return url.protocol === 'https:' && !url.username && !url.password;
        } catch {
          return false;
        }
      };
      const flowUrl =
        oauthFlow === 'device-code'
          ? oauthFields.deviceAuthorizationUrl.trim()
          : oauthFields.authorizeUrl.trim();
      if (
        !flowUrl ||
        !tokenUrl ||
        !clientId ||
        !httpsOk(flowUrl) ||
        !httpsOk(tokenUrl)
      ) {
        const invalid =
          !flowUrl || !httpsOk(flowUrl)
            ? oauthFlow === 'device-code'
              ? 'deviceAuthorizationUrl'
              : 'authorizeUrl'
            : !tokenUrl || !httpsOk(tokenUrl)
              ? 'tokenUrl'
              : 'clientId';
        reportFieldError(`oauth:${invalid}`, t('settings.providers.custom.errors.oauthInvalid'));
        return;
      }
      auth = {
        method: 'oauth',
        oauth:
          oauthFlow === 'device-code'
            ? {
                ...(initialOAuth?.flow === 'device-code' && initialOAuth.extraDeviceParams
                  ? { extraDeviceParams: { ...initialOAuth.extraDeviceParams } }
                  : {}),
                ...(initialOAuth?.modelsDiscoveryUrl
                  ? { modelsDiscoveryUrl: initialOAuth.modelsDiscoveryUrl }
                  : {}),
                flow: 'device-code',
                deviceAuthorizationUrl: flowUrl,
                tokenUrl,
                clientId,
                scopes,
              }
            : {
                ...(initialOAuth && initialOAuth.flow !== 'device-code'
                  ? {
                      ...(initialOAuth.redirectPort !== undefined
                        ? { redirectPort: initialOAuth.redirectPort }
                        : {}),
                      ...(initialOAuth.extraAuthParams
                        ? { extraAuthParams: { ...initialOAuth.extraAuthParams } }
                        : {}),
                    }
                  : {}),
                ...(initialOAuth?.modelsDiscoveryUrl
                  ? { modelsDiscoveryUrl: initialOAuth.modelsDiscoveryUrl }
                  : {}),
                flow: 'authorization-code',
                authorizeUrl: flowUrl,
                tokenUrl,
                clientId,
                scopes,
              },
      };
    } else if (authMode === 'none') {
      auth = { method: 'none' };
    }
    const id =
      editing && initial
        ? initial.id
        : uniqueCustomProviderId(trimmedName, new Set(existingIds ?? []));
    const invalidLimit = applyImageLimits(runtimes, imageLimits);
    if (invalidLimit) {
      setImageScope(invalidLimit.invalid);
      setShowAdvanced(true);
      toast.error(t('settings.providers.custom.fields.invalidImageLimit'));
      return;
    }
    const config: CustomProviderConfig = {
      id,
      name: trimmedName,
      ...(auth ? { auth } : {}),
      runtimes,
    };
    savingRef.current = true;
    setSaving(true);
    try {
      if (editing) {
        const updateOptions: CustomProviderUpdateOptions = {
          source: 'manual-settings',
          ...(mergeExistingHeaderAgents.length > 0 ? { mergeExistingHeaderAgents } : {}),
        };
        const result = await api.updateCustomProvider(config, keys, updateOptions);
        if (result?.ok === false) {
          setImageGenerationReloadConfirmation({
            config,
            keys,
            busyCount: result.busyCount,
            ...(mergeExistingHeaderAgents.length > 0 ? { mergeExistingHeaderAgents } : {}),
          });
          savingRef.current = false;
          setSaving(false);
          return;
        }
        toast.success(t('settings.providers.custom.toast.updated'));
      } else {
        const result = await api.createCustomProvider(config, keys, { source: 'manual-settings' });
        if (result?.ok === false) {
          setImageGenerationReloadConfirmation({ config, keys, busyCount: result.busyCount });
          savingRef.current = false;
          setSaving(false);
          return;
        }
        toast.success(t('settings.providers.custom.toast.created'));
      }
      onSaved();
    } catch (e) {
      const ipc = extractIpcError(e);
      toast.error(customProviderPartialSaveMessage(e, t) ?? ipc?.message ?? t('settings.providers.custom.toast.saveFailed'));
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    name,
    imageLimits,
    activeTab,
    simpleAdding,
    draft,
    rowId,
    reportFieldError,
    keyHydrationReady,
    keySync,
    keySyncTargetsFor,
    rt,
    authMode,
    oauthFlow,
    oauthFields,
    initialOAuth,
    editing,
    initial,
    existingIds,
    matchesEndpointTemplate,
    onSaved,
    keyHydrationFailed,
    showAdvanced,
    savedBaselineFor,
    t,
  ]);

  const saveWithImageGenerationRestartPolicy = useCallback(
    async (policy: CodexImageGenerationRestartPolicy) => {
      const pending = imageGenerationReloadConfirmationRef.current;
      if (!pending || savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      try {
        const options: CustomProviderUpdateOptions = {
          source: 'manual-settings',
          codexImageGenerationRestartPolicy: policy,
          ...(editing && pending.mergeExistingHeaderAgents?.length
            ? { mergeExistingHeaderAgents: pending.mergeExistingHeaderAgents }
            : {}),
        };
        const result = editing
          ? await api.updateCustomProvider(pending.config, pending.keys, options)
          : await api.createCustomProvider(pending.config, pending.keys, options);
        if (result.ok === false) {
          const next = { ...pending, busyCount: result.busyCount };
          imageGenerationReloadConfirmationRef.current = next;
          setImageGenerationReloadConfirmation(next);
          savingRef.current = false;
          setSaving(false);
          return;
        }
        toast.success(
          t(
            editing
              ? 'settings.providers.custom.toast.updated'
              : 'settings.providers.custom.toast.created',
          ),
        );
        onSaved();
      } catch (error) {
        const ipc = extractIpcError(error);
        toast.error(customProviderPartialSaveMessage(error, t) ?? ipc?.message ?? t('settings.providers.custom.toast.saveFailed'));
        savingRef.current = false;
        setSaving(false);
      }
    },
    [editing, onSaved, t],
  );

  const vertexUnavailable = detectedVertex && f.apiKey.trim() && vertexCatalogUnavailable(
    { ...detectedVertex, modelsUrl: f.modelsUrl.trim() || detectedVertex.modelsUrl }, authMode, detection?.code);
  const detectionAuthFailed = !editing && !vertexUnavailable && detection?.signature === detectionSignature &&
    authMode === 'apiKey' && detection.code === 'AUTH_INVALID';
  const detectionKeyMissing = detectionAuthFailed && !f.apiKey.trim();

  const selectedModelCount = f.models.filter((model) => model.id.trim()).length;
  const awaitingPresetChoice = detection?.signature === detectionSignature && (detection.pending || detection.preset);
  const savesSeparateRuntime = Boolean(draft) && AGENTS.some((agent) => {
    if (agent === 'pi' || !draft?.config.runtimes[agent]) return false;
    const runtime = rt[agent];
    return !followsDefaultConnection(agent, runtime, rt.pi) &&
      (runtime.baseUrl.trim().length > 0 || runtimeHasUnsavedProtocolChoice(agent, runtime, false));
  });
  const piOnlyHintId = simpleAdding && activeTab === 'pi' && !templateBound &&
    selectedModelCount > 0 && !mediaOnly && !savesSeparateRuntime &&
    (!awaitingPresetChoice || name.trim().length > 0)
    ? fieldId('pi-only-hint')
    : undefined;
  const storedModelFetchSummary = modelFetchSummary[activeTab];
  const activeModelFetchSummary = storedModelFetchSummary?.signature ===
    providerModelFetchRequestSignature(f, authMode) &&
    (storedModelFetchSummary.status !== 'loading' || fetchingModels[activeTab])
      ? storedModelFetchSummary : undefined;
  const modelSummaryTitle = selectedModelCount > 0
    ? t('settings.providers.custom.fetch.selectedCount', { count: selectedModelCount })
    : activeModelFetchSummary?.status === 'loading'
      ? t('settings.providers.custom.fetch.fetching')
      : activeModelFetchSummary?.status === 'error'
        ? t('settings.providers.custom.fetch.failedRetry')
        : activeModelFetchSummary?.status === 'success'
          ? t('settings.providers.custom.fetch.selectedCount', { count: 0 })
          : t('settings.providers.custom.fetch.notFetched');
  const modelSummaryDetail = activeModelFetchSummary?.status === 'success'
    ? t('settings.providers.custom.fetch.availableCount', { count: activeModelFetchSummary.count })
    : selectedModelCount > 0 && activeModelFetchSummary?.status === 'error'
      ? t('settings.providers.custom.fetch.retryFailed')
      : selectedModelCount > 0 && activeModelFetchSummary?.status === 'loading'
        ? t('settings.providers.custom.fetch.fetching')
        : null;

  const activeSavedBaseline = savedBaselineFor(activeTab);
  const activeSavedEndpointUnchanged =
    activeSavedBaseline != null &&
    f.baseUrl.trim() === activeSavedBaseline.baseUrl.trim() &&
    f.modelsUrl.trim() === activeSavedBaseline.modelsUrl.trim();
  const activeKeyCanRemainSaved = hasKey[activeTab] && activeSavedEndpointUnchanged;
  const activeHeadersCanRemainSaved =
    initial?.runtimes[activeTab]?.headersState === 'configured' &&
    authMode === 'apiKey' &&
    activeSavedEndpointUnchanged;
  const keyPlaceholder = activeKeyCanRemainSaved
    ? t('settings.providers.custom.fields.apiKeyEditPlaceholder')
    : t('settings.providers.custom.fields.apiKeyPlaceholder');

  const renderImageGenerationHelpContent = () => {
    const idPrefix = 'custom-provider-image-generation-help';
    return (
      <div className="flex flex-col gap-3">
        <section aria-labelledby={`${idPrefix}-condition`} className="flex flex-col gap-1">
          <div
            id={`${idPrefix}-condition`}
            className="text-12 font-semibold text-[var(--text-primary)]"
          >
            {t('settings.providers.custom.fields.runtimeSupportsImageGenerationConditionTitle')}
          </div>
          <p className="leading-5">
            {t('settings.providers.custom.fields.runtimeSupportsImageGenerationCondition')}
          </p>
        </section>
        <section aria-labelledby={`${idPrefix}-endpoints`} className="flex flex-col gap-1">
          <div
            id={`${idPrefix}-endpoints`}
            className="text-12 font-semibold text-[var(--text-primary)]"
          >
            {t('settings.providers.custom.fields.runtimeSupportsImageGenerationEndpointsTitle')}
          </div>
          <p className="leading-5">
            {t('settings.providers.custom.fields.runtimeSupportsImageGenerationEndpoints')}
          </p>
          <div className="flex flex-col items-start gap-1.5">
            {/* design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版） */}
            <code className="max-w-full break-all rounded-[6px] bg-[var(--surface-chip)] px-2 py-1 font-mono text-11 leading-4 text-[var(--text-primary)]">
              /images/generations
            </code>
            {/* design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版） */}
            <code className="max-w-full break-all rounded-[6px] bg-[var(--surface-chip)] px-2 py-1 font-mono text-11 leading-4 text-[var(--text-primary)]">
              /images/edits
            </code>
          </div>
        </section>
        <section aria-labelledby={`${idPrefix}-permissions`} className="flex flex-col gap-1">
          <div
            id={`${idPrefix}-permissions`}
            className="text-12 font-semibold text-[var(--text-primary)]"
          >
            {t('settings.providers.custom.fields.runtimeSupportsImageGenerationPermissionsTitle')}
          </div>
          <p className="leading-5">
            {t('settings.providers.custom.fields.runtimeSupportsImageGenerationPermissions')}
          </p>
        </section>
      </div>
    );
  };

  if (suspended) return null;

  return (
    <Dialog.Root open={dialog.open} onOpenChange={(open) => { if (!open) dismissTopmostLayer(); }}>
      <Dialog.Portal>
        <Dialog.Overlay
          data-custom-provider-dialog-scrim="true"
          className="modal-scrim fixed inset-0 z-modal"
          style={WINDOW_DRAG_STYLE}
        />
      <Dialog.Content
        ref={dialogPanelRef}
        aria-describedby={undefined}
        aria-labelledby="custom-provider-dialog-title"
        onPointerDownOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          dialog.onOpenAutoFocus();
          event.preventDefault();
          dialogPanelRef.current?.querySelector<HTMLInputElement>('input')?.focus();
        }}
        onCloseAutoFocus={event => { if (suspendedRef.current) event.preventDefault(); else dialog.onCloseAutoFocus(event); }}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
        }}
        style={WINDOW_NO_DRAG_STYLE}
        onChangeCapture={(event) => {
          const target = event.target;
          if (!(target instanceof HTMLElement) || !fieldError) return;
          if (target.id === fieldError.id) {
            setFieldError(null);
            return;
          }
          const key = fieldError.id.slice(formId.length + 1);
          const agent = key.slice(0, key.indexOf(':'));
          if (
            key === `${agent}:add-model` &&
            target.id.startsWith(`${formId}-${agent}:model:`)
          ) {
            setFieldError(null);
          }
        }}
        className={cn(
          'modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[88vh] w-[min(600px,calc(100vw-32px))] flex-col outline-none',
          '[&_button:focus-visible]:outline-none [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-[var(--focus-ring)]',
        )}
      >
        <div className="flex items-center px-3 py-3">
          <div className="flex items-center gap-2.5 pl-2">
            <Sparkles size={20} className="text-[var(--settings-section-title)]" />
            <Dialog.Title asChild><h2
              id="custom-provider-dialog-title"
              className="text-18 font-medium text-[var(--settings-section-title)]"
            >
              {editing
                ? t('settings.providers.custom.dialog.editTitle')
                : t('settings.providers.custom.dialog.createTitle')}
            </h2></Dialog.Title>
          </div>
        </div>

        <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-4 pb-4">
          <p className="text-13 leading-[1.55] text-[var(--settings-section-desc)]">
            {t('settings.providers.custom.dialog.desc')}
          </p>

          {!editing && !simpleAdding && presets.length > 0 && (
            <div className="flex flex-col gap-2">
              <FieldLabel>{t('settings.providers.custom.presets.label')}</FieldLabel>
              <PresetDropdown
                presets={presets}
                appliedPreset={appliedPreset}
                onApply={applyPreset}
                label={t('settings.providers.custom.presets.label')}
                placeholder={t('settings.providers.custom.presets.placeholder')}
                locale={i18n.language}
                open={presetMenuOpen}
                onOpenChange={(open) => {
                  setChildLayer((current) => {
                    if (open) {
                      return current?.kind === 'model-picker' ? current : { kind: 'preset-menu' };
                    }
                    return current?.kind === 'preset-menu' ? null : current;
                  });
                }}
              />
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <FormField
              id={fieldId('name')}
              label={t('settings.providers.custom.fields.name')}
              className={simpleAdding ? '[&>div>p:last-child]:!min-h-4' : undefined}
              error={errorFor('name')}
              required
              reserveFeedback
            >
              {(control) => (
                !editing && onSelectProvider ? (
                  <ProviderNameSearch {...control} surface="ivory" value={name} onChange={setName}
                    placeholder={t('settings.providers.custom.fields.namePlaceholder')}
                    choices={providerChoices} disabled={saving} open={!saving && childLayer?.kind === 'provider-search'}
                    onOpenChange={open => setChildLayer(current => open
                      ? (current?.kind === 'model-picker' ? current : { kind: 'provider-search' })
                      : current?.kind === 'provider-search' ? null : current)}
                    onSelect={target => { if (!savingRef.current) onSelectProvider(target); }} />
                ) : (
                <SettingsTextInput
                  {...control}
                  surface="ivory"
                  size={simpleAdding ? 'md' : undefined}
                  value={name}
                  onChange={setName}
                  placeholder={t('settings.providers.custom.fields.namePlaceholder')}
                />
                )
              )}
            </FormField>
          </div>

          {!initial?.auth?.native && <>
          {!simpleAdding && <div className="flex flex-col gap-2">
            <FieldLabel>{t('settings.providers.custom.authMode.label')}</FieldLabel>
            <SegmentedControl
              data-settings-search-action="Choose how the custom provider authenticates"
              aria-label={t('settings.providers.custom.authMode.label')}
              value={authMode}
              density="lg"
              onValueChange={(mode) => {
                changeAuthMode(mode);
                setTest({ 'claude-code': IDLE_TEST, codex: IDLE_TEST, pi: IDLE_TEST });
              }}
              options={(['apiKey', 'oauth', 'none'] as const).map((mode) => ({
                value: mode,
                label: t(`settings.providers.custom.authMode.${mode}`),
              }))}
            />
            {authMode === 'oauth' && (
              <>
                <span className="text-12 leading-snug text-[var(--text-tertiary)]">
                  {t('settings.providers.custom.authMode.oauthHelp')}
                </span>
                <div className="flex flex-col gap-1.5">
                  <FieldLabel>{t('settings.providers.custom.authMode.flowLabel')}</FieldLabel>
                  <SegmentedControl
                    data-settings-search-action="Choose the OAuth sign-in flow for the custom provider"
                    aria-label={t('settings.providers.custom.authMode.flowLabel')}
                    value={oauthFlow}
                    onValueChange={setOauthFlow}
                    density="lg"
                    options={(['authorization-code', 'device-code'] as const).map((flow) => ({
                      value: flow,
                      label: t(`settings.providers.custom.authMode.flow.${flow}`),
                    }))}
                  />
                </div>
                {(
                  [
                    [
                      oauthFlow === 'device-code' ? 'deviceAuthorizationUrl' : 'authorizeUrl',
                      oauthFlow === 'device-code'
                        ? 'https://auth.example.com/oauth2/device'
                        : 'https://auth.example.com/oauth2/authorize',
                    ],
                    ['tokenUrl', 'https://auth.example.com/oauth2/token'],
                    ['clientId', 'client_id'],
                    ['scopes', 'openid offline_access ...'],
                  ] as const
                ).map(([field, ph]) => (
                  <div key={field} className="flex flex-col gap-1.5">
                    <FormField
                      id={fieldId(`oauth:${field}`)}
                      label={t(`settings.providers.custom.authMode.fields.${field}`)}
                      error={errorFor(`oauth:${field}`)}
                      required
                      reserveFeedback
                    >
                      {(control) => (
                        <SettingsTextInput
                          {...control}
                          surface="ivory"
                          value={oauthFields[field]}
                          onChange={(v) => setOauthFields((prev) => ({ ...prev, [field]: v }))}
                          placeholder={ph}
                        />
                      )}
                    </FormField>
                  </div>
                ))}
              </>
            )}
            {authMode === 'none' && (
              <span className="text-12 leading-snug text-[var(--text-tertiary)]">
                {t('settings.providers.custom.authMode.noneHelp')}
              </span>
            )}
          </div>}

          {!simpleAdding && <div className="flex flex-col gap-2">
            <FieldLabel>{t('settings.providers.custom.fields.protocols')}</FieldLabel>
            <SegmentedControl
              data-settings-search-action="Switch which runtime's endpoint, protocol and models are being edited"
              role="tablist"
              aria-label={t('settings.providers.custom.fields.protocols')}
              value={activeTab}
              onValueChange={(agent) => {
                setChildLayer(null);
                setActiveTab(agent);
              }}
              fullWidth
              density="lg"
              optionClassName="text-13 px-2"
              options={VISIBLE_AGENTS.map((agent) => {
                const meta = TAB_META[agent];
                const Mark = meta.Mark;
                return {
                  value: agent,
                  label: (
                    <>
                      <Mark size={14} className="shrink-0" />
                      <span className="whitespace-nowrap">{t(meta.labelKey)}</span>
                      {rt[agent].baseUrl.trim().length > 0 && (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--remote-status-ready)]" />
                      )}
                    </>
                  ),
                };
              })}
            />
            <span className="text-12 leading-snug text-[var(--text-tertiary)]">
              {templateBound ? (boundPreset ? presetDisplayName(boundPreset, i18n.language) : name) : !editing && onDetected ? t('settings.providers.detection.hint') : activeTab === 'codex' ? (
                <>
                  <span>{t('settings.providers.custom.protocol.codexUpstream')}</span>
                  <span>{t(customProviderCodexWireProtocolOption(f.wireProtocol).labelKey)}</span>
                </>
              ) : t(TAB_META[activeTab].helpKey)}
            </span>
          </div>}

          <div
            className="flex flex-col gap-4 rounded-xl p-4"
            style={{
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--settings-theme-card-border)',
            }}
          >
            <div className="flex flex-col gap-1.5">
              <FormField
                id={fieldId(`${activeTab}:baseUrl`)}
                label={t('settings.providers.custom.fields.baseUrl')}
                error={errorFor(`${activeTab}:baseUrl`)}
                hint={showRealtimeHttpsHint ? t('settings.providers.connection.realtimeHttpsRequired') : undefined}
                labelAction={!simpleAdding && !templateBound && (
                  <Button data-settings-search-action="Open runtime fill for this connection draft"
                    ref={runtimeFillTriggerRef}
                    variant="secondary"
                    size="xs"
                    tone="quiet"
                    compact
                    type="button"
                    onClick={openRuntimeFill}
                    className="text-12"
                  >
                    {t('settings.providers.custom.runtimeFill.action')}
                  </Button>
                )}
                reserveFeedback={!simpleAdding}
              >
                {(control) => (
                  <SettingsTextInput
                    {...control}
                    data-settings-search-action="Enter the base URL of the current provider draft"
                    surface="ivory"
                    size={simpleAdding ? 'md' : undefined}
                    value={displayedBaseUrl}
                    readOnly={fixedTemplateEndpoint}
                    onChange={(v) => {
                      if (!fixedTemplateEndpoint) patch(activeTab, (x) => {
                        if (simpleAdding && activeTab === 'pi' && !x.catalogPresetId &&
                            (x.wireProtocol === PI_DEFAULT_WIRE ||
                              (x.wireProtocol === 'google-generative-ai' && usesNativeGoogleProtocol(x.baseUrl)))) {
                          return { ...x, baseUrl: v, wireProtocol: usesNativeGoogleProtocol(v) ? 'google-generative-ai' : PI_DEFAULT_WIRE };
                        }
                        return { ...x, baseUrl: v };
                      });
                    }}
                    placeholder={t('settings.providers.custom.fields.baseUrlPlaceholder')}
                  />
                )}
              </FormField>
            </div>

            {(simpleAdding || authMode === 'apiKey') && (
              <div className="flex flex-col gap-1.5">
                <FormField
                  id={fieldId(`${activeTab}:apiKey`)}
                  label={t('settings.providers.custom.fields.apiKey')}
                  error={errorFor(`${activeTab}:apiKey`) ?? (detectionAuthFailed && !detectionKeyMissing ? t('settings.providers.detection.authRejected') : undefined)}
                  hint={detectionKeyMissing ? t('settings.providers.detection.keyRequired') : simpleAdding ? undefined : t('settings.providers.custom.fields.apiKeyHelp')}
                  labelAction={
                    activeKeyCanRemainSaved &&
                    f.apiKey.trim() && (
                      <span
                        className="flex items-center gap-1 rounded-full px-2 py-0.5 text-11 font-medium"
                        style={{
                          backgroundColor: 'var(--settings-btn-secondary-bg)',
                          color: 'var(--settings-section-desc)',
                        }}
                      >
                        <Check size={11} strokeWidth={2.5} />
                        {t('settings.providers.custom.fields.apiKeySaved')}
                      </span>
                    )
                  }
                >
                  {(control) => (
                    <SettingsTextInput
                      {...control}
                      data-settings-search-action="Enter the API key of the current provider draft"
                      key={activeTab}
                      surface="ivory"
                      size={simpleAdding ? 'md' : undefined}
                      value={f.apiKey}
                      onChange={(v) => {
                        keyEditRevisionRef.current[activeTab] += 1;
                        setKeySync(previous => {
                          const next = { ...previous };
                          for (const source of VISIBLE_AGENTS) {
                            if (source !== activeTab && next[source]) {
                              next[source] = { ...next[source], [activeTab]: false };
                            }
                          }
                          if (next[activeTab] === undefined) next[activeTab] = null;
                          return next;
                        });
                        patch(activeTab, (x) => ({ ...x, apiKey: v }));
                      }}
                      placeholder={keyPlaceholder}
                      mono={!simpleAdding}
                      secret
                    />
                  )}
                </FormField>
                {keySyncTargets.length > 0 && (
                  <fieldset className="mt-2 flex min-w-0 flex-col gap-1 border-0 border-t border-solid border-[var(--border-default)] pt-3">
                    <legend className="sr-only">{t('settings.providers.custom.keySync.title')}</legend>
                    <div className="text-13 font-medium text-[var(--settings-section-title)]">
                      {t('settings.providers.custom.keySync.title')}
                    </div>
                    {keySyncTargets.map(agent => (
                      <label key={agent} className="flex min-h-9 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 text-13 text-[var(--settings-section-title)]">
                        <ProviderKeySyncCheckbox checked={keySync[activeTab]?.[agent] === true} disabled={saving}
                          onChange={event => {
                            const checked = event.currentTarget.checked;
                            setKeySync(previous => {
                              const next = { ...previous };
                              if (checked) for (const source of VISIBLE_AGENTS) {
                                if (source !== activeTab && next[source]) {
                                  next[source] = { ...next[source], [agent]: false };
                                }
                              }
                              next[activeTab] = { ...next[activeTab], [agent]: checked };
                              return next;
                            });
                          }} />
                        <span>{t(TAB_META[agent].labelKey)}</span>
                        <span className="text-12 text-[var(--settings-section-desc)]">
                          {t(loadedKeyRef.current[agent].trim() === loadedKeyRef.current[activeTab].trim()
                            ? 'settings.providers.custom.keySync.sameKey'
                            : 'settings.providers.custom.keySync.differentKey')}
                        </span>
                      </label>
                    ))}
                    <p className="text-12 text-[var(--settings-section-desc)]">
                      {t('settings.providers.custom.keySync.help')}
                    </p>
                  </fieldset>
                )}
              </div>
            )}

          {!editing && detection?.signature === detectionSignature && (!detectionAuthFailed || detection.preset) && (
            <div className="flex flex-col gap-2 rounded-xl border border-[var(--border-default)] p-3 text-13 text-[var(--text-secondary)]" role="status">
              <span>{detection.pending ? t('settings.providers.detection.pending') : detection.preset
                ? t('settings.providers.detection.matched', { name: presetDisplayName(detection.preset, i18n.language) })
                : t(detection.ambiguous ? 'settings.providers.detection.ambiguous' : 'settings.providers.detection.custom')}</span>
              {detection.code && !detectionAuthFailed && <span className="text-[var(--error-fg)]">{t(vertexUnavailable
                ? 'settings.providers.models.vertexCatalogUnavailable' : `providerError.${detection.code}`)}</span>}
              {detection.preset && <div className="flex flex-wrap gap-2">
                <Button type="button" variant="secondary" onClick={() => enterDetectedProvider(detection.preset!)}>{t('settings.providers.detection.configure')}</Button>
                <Button type="button" variant="secondary" tone="quiet" onClick={() => setDetection(null)}>{t('settings.providers.detection.keepCustom')}</Button>
              </div>}
            </div>
          )}
                <div className="flex flex-col gap-2 text-13 text-[var(--text-secondary)]">
                  {authMode === 'oauth' ? (
                    <>
                      <span>{t('settings.providers.connection.modelCount', { count: selectedModelCount })}</span>
                      {!simpleAdding && <span className="text-12">{t('settings.providers.connection.modelsAutomatic')}</span>}
                    </>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-y border-[var(--border-default)] py-4">
                      <div className="flex min-w-0 flex-col gap-1" role="status">
                        <span className="text-[var(--settings-section-title)]">{modelSummaryTitle}</span>
                        {modelSummaryDetail && <span className="text-12">{modelSummaryDetail}</span>}
                      </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      compact
                      loading={fetchingModels[activeTab]}
                  ref={modelPickerTriggerRef}
                  type="button"
                  onClick={() => void handleFetchModels()}
                  disabled={anyFetching}
                    >
                      <RefreshCw size={13} />
                      {t('settings.providers.custom.fetch.button')}
                    </Button>
                    </div>
                  )}
                    <button type="button"
                      className="flex min-h-8 items-center gap-1 self-start text-13 font-medium text-[var(--settings-section-title)] rounded-full focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                      aria-expanded={manualOpen} aria-controls={fieldId('manual-fields')}
                      onClick={() => setManualOpen(open => !open)}>
                      <ChevronDown size={14} aria-hidden className={cn('transition-transform', manualOpen && 'rotate-180')} />
                      {t('settings.providers.connection.manualAdd')}
                    </button>
                  {manualOpen && (() => {
                    const manualModelIds = [...new Set(manualModel.split(/[,\n]/).map((id) => id.trim()).filter(Boolean))];
                    const catalogForTab = catalogModels?.[activeTab];
                    const contextModelIds = new Set<string>();
                    let manualMissingTrustedWindow = false;
                    for (const id of manualModelIds.length ? manualModelIds : ['']) {
                      const existing = f.models.find((model) => model.id === id);
                      const catalogModel = catalogForTab?.find((model) => model.id === id);
                      const effectiveMode = manualModelMode === 'inherit'
                        ? (existing?.discoveredMetadata?.mode ?? catalogModel?.mode)
                        : manualModelMode;
                      if (!acceptsManualContextWindow(id, effectiveMode)) continue;
                      contextModelIds.add(id);
                      if (!hasTrustedContextWindow(existing, catalogModel)) manualMissingTrustedWindow = true;
                    }
                    const showManualContextWindow = contextModelIds.size > 0;
                    return (
                  <div id={fieldId('manual-fields')} className="flex flex-col gap-3 pl-5">
                  {simpleAdding && f.models.filter(model => model.id.trim()).map(model => {
                    const catalogModel = catalogForTab?.find((entry) => entry.id === model.id);
                    const effectiveMode = model.mode ?? model.discoveredMetadata?.mode ?? catalogModel?.mode;
                    const isNonChat = !acceptsManualContextWindow(model.id, effectiveMode);
                    const needsContextWindow = !isNonChat && !hasTrustedContextWindow(model, catalogModel);
                    return (
                    <div key={model.id} className="flex flex-col gap-1 border-b border-[var(--border-default)] py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 break-words text-[var(--text-primary)]">{model.id}</span>
                        <div className="flex shrink-0 items-center gap-2">
                          {needsContextWindow && (
                            <Button type="button" variant="secondary" tone="quiet" size="sm"
                              data-settings-search-action="Open the context limit field for this model in the current provider draft"
                              aria-label={`${t('settings.providers.connection.editContextWindow')} ${model.id}`}
                              onClick={() => {
                                setManualModel(model.id);
                                setManualModelMode(model.mode ?? 'inherit');
                                setManualContextWindow(
                                  model.contextWindow !== undefined ? String(model.contextWindow) : '',
                                );
                                setFieldError(null);
                                const targetId = fieldId(`${activeTab}:manualContextWindow`);
                                setManualContextFocusTarget((prev) => ({
                                  id: targetId,
                                  seq: (prev?.seq ?? 0) + 1,
                                }));
                              }}>
                              {t('settings.providers.connection.editContextWindow')}
                            </Button>
                          )}
                          <Button type="button" variant="secondary" size="sm" className="shrink-0"
                            data-settings-search-action="Remove this model from the current provider draft"
                            aria-label={`${t('settings.providers.connection.removeModel')} ${model.id}`}
                            onClick={() => patch(activeTab, value => ({ ...value, models: value.models.filter(row => row.id !== model.id) }))}>
                            {t('settings.providers.connection.removeModel')}
                          </Button>
                        </div>
                      </div>
                      {needsContextWindow && (
                        <span className="text-12 text-[var(--warning-fg)]">
                          {t('settings.providers.connection.manualContextWindowUnverified')}
                        </span>
                      )}
                      {!isNonChat && hasPositiveContextWindow(model.contextWindow) && (
                        <span className="text-12 text-[var(--text-secondary)]">
                          {t('settings.providers.connection.manualContextWindowValue', {
                            tokens: model.contextWindow.toLocaleString(i18n.language),
                          })}
                        </span>
                      )}
                    </div>
                    );
                  })}
                  <FormField id={fieldId(`${activeTab}:manualModel`)} label={t(simpleAdding ? 'settings.providers.connection.manualId' : 'settings.providers.connection.manualModel')} error={errorFor(`${activeTab}:manualModel`)}>
                        {(control) => (
                          <SettingsTextInput {...control} surface="ivory" value={manualModel}
                      onChange={setManualModel} />
                        )}
                  </FormField>
                  <FormField id={fieldId(`${activeTab}:manualModelMode`)}
                    label={t('settings.providers.custom.fields.modelType')}
                    hint={t('settings.providers.connection.manualModelTypeHint')}>
                    {(control) => (
                      <Select {...control} label={t('settings.providers.custom.fields.modelType')}
                        data-settings-search-action="Choose the type for manually entered models in the current provider draft"
                        value={manualModelMode} onValueChange={setManualModelMode}
                        options={[
                          { value: 'inherit', label: t('settings.providers.connection.modelTypeAutomatic') },
                          { value: 'chat', label: t('settings.providers.models.kindFilter.chat') },
                          { value: 'evaluation', label: t('newChat.modelSelector.category.decision') },
                          ...([
                            ['image_generation', 'image'], ['video_generation', 'video'],
                            ['audio_speech', 'tts'], ['audio_transcription', 'stt'],
                            ['audio_generation', 'audio'], ['realtime', 'realtime'], ['embedding', 'embedding'],
                          ] as const).map(([value, category]) => ({ value, label: t(`newChat.modelSelector.category.${category}`) })),
                        ]} />
                    )}
                  </FormField>
                  {showManualContextWindow && (
                    <>
                      {manualMissingTrustedWindow && (
                        <p role="status" className="text-12 leading-snug text-[var(--warning-fg)]">
                          {t('settings.providers.connection.manualContextWindowUnverifiedHint')}
                        </p>
                      )}
                      <FormField
                        id={fieldId(`${activeTab}:manualContextWindow`)}
                        label={t('settings.providers.connection.manualContextWindow')}
                        hint={t('settings.providers.connection.manualContextWindowHint')}
                        error={errorFor(`${activeTab}:manualContextWindow`)}
                      >
                        {(control) => (
                          <SettingsTextInput
                            {...control}
                            data-settings-search-action="Enter the context limit for the manual model in the current provider draft"
                            surface="ivory"
                            inputMode="text"
                            maxLength={32}
                            value={manualContextWindow}
                            onChange={(value) => {
                              setManualContextWindow(value);
                              if (fieldError?.id === fieldId(`${activeTab}:manualContextWindow`)) {
                                setFieldError(null);
                              }
                            }}
                          />
                        )}
                      </FormField>
                    </>
                  )}
                  <Button variant="secondary"
                    data-settings-search-action="Apply the manual model fields to the current provider draft"
                    disabled={!manualModel.trim()} onClick={() => {
                    const trimmedContextWindow = manualContextWindow.trim();
                    let parsedContextWindow: number | undefined;
                    if (showManualContextWindow && trimmedContextWindow !== '') {
                      const parsed = parseContextTokenInput(trimmedContextWindow);
                      if (
                        parsed === null ||
                        parsed < MIN_CONTEXT_WINDOW_BUDGET ||
                        parsed > MAX_CONTEXT_WINDOW_BUDGET
                      ) {
                        reportFieldError(
                          `${activeTab}:manualContextWindow`,
                          t('settings.providers.models.advanced.contextInvalid', {
                            min: MIN_CONTEXT_WINDOW_BUDGET.toLocaleString(i18n.language),
                            max: MAX_CONTEXT_WINDOW_BUDGET.toLocaleString(i18n.language),
                          }),
                        );
                        return;
                      }
                      parsedContextWindow = parsed;
                    }
                    patch(activeTab, (runtime) => ({ ...runtime, models: [
                      ...runtime.models.filter((model) => model.id.trim()).map(model =>
                        manualModelIds.includes(model.id)
                          ? {
                              ...model,
                              mode: manualModelMode === 'inherit' ? undefined : manualModelMode,
                              nativeApi: manualModelMode === 'evaluation' ? 'typesafe-system-one' as const
                                : model.nativeApi === 'typesafe-system-one' ? undefined : model.nativeApi,
                              ...(parsedContextWindow !== undefined && contextModelIds.has(model.id)
                                ? { contextWindow: parsedContextWindow }
                                : {}),
                            }
                          : model),
                      ...manualModelIds.filter((id) => !runtime.models.some((model) => model.id === id))
                        .map((id) => ({
                          id,
                          name: id,
                          ...(manualModelMode === 'inherit' ? {} : { mode: manualModelMode }),
                          ...(manualModelMode === 'evaluation' ? { nativeApi: 'typesafe-system-one' as const } : {}),
                          ...(parsedContextWindow !== undefined && contextModelIds.has(id)
                            ? { contextWindow: parsedContextWindow }
                            : {}),
                        })),
                    ] }));
                    setManualModel('');
                    setManualModelMode('inherit');
                    setManualContextWindow('');
                    setFieldError(null);
                  }}>{t('settings.providers.custom.fields.addModel')}</Button>
                  </div>
                    );
                  })()}
                </div>

            <button
              type="button"
              onClick={() => setShowAdvanced(open => !open)}
              aria-expanded={showAdvanced}
              aria-controls={fieldId('advanced-fields')}
              className="flex min-h-8 items-center gap-1 self-start text-13 font-medium text-[var(--settings-section-title)] rounded-full focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <ChevronDown size={14} aria-hidden className={cn('transition-transform', showAdvanced && 'rotate-180')} />
              {t('settings.providers.custom.advanced.label')}
            </button>
            {showAdvanced && (
              <div id={fieldId('advanced-fields')} className="flex flex-col gap-4">
                {!initial?.auth?.native && !mediaOnly && (
                  <div className="flex flex-col gap-2">
                    <FieldLabel>{t('settings.providers.custom.fields.imageLimit')}</FieldLabel>
                    <Select label={t('settings.providers.custom.fields.imageLimit')}
                      value={imageScope ? 'model:' + imageScope : 'default'}
                      onValueChange={key => setImageScope(key === 'default' ? '' : key.slice('model:'.length))}
                      options={[{ value: 'default', label: t('settings.providers.custom.fields.imageDefault') },
                        ...imageModels.map(id => ({ value: 'model:' + id, label: id }))]} />
                    <div className="grid grid-cols-2 gap-3">
                      {(['max', 'margin'] as const).map(key => (
                        <FormField key={key} id={fieldId('images-' + key)}
                          label={key === 'max' ? t('settings.providers.custom.fields.imageMax') : t('settings.providers.custom.fields.imageMargin')}>
                          {control => (
                            <SettingsTextInput {...control} surface="ivory" inputClassName="scroll-my-24" value={imageFields[key]}
                              placeholder={(imageScope && !imageFields.max && imageLimits.get('')?.[key]) || (key === 'margin' ? '0' : '')}
                              onChange={value => setImageLimits(previous => new Map(previous).set(imageScope,
                                key === 'max' && !value ? { max: '', margin: '' } : { ...imageFields, [key]: value }))} />
                          )}
                        </FormField>
                      ))}
                    </div>
                    <p className="text-12 text-[var(--text-secondary)]">{t('settings.providers.custom.fields.imageLimitHint')}</p>
                  </div>
                )}
            {(editing || !onDetected) && !templateBound && (
              <div className="flex flex-col gap-1.5">
                <FieldLabel>{t('settings.providers.custom.fields.wireProtocol')}</FieldLabel>
                <div className="flex flex-wrap gap-1.5">
                  {CUSTOM_PROVIDER_CODEX_WIRE_PROTOCOLS.map((option) => (
                    <button
                      key={option.value}
                      aria-pressed={f.wireProtocol === option.value}
                      type="button"
                      onClick={() => changeWireProtocol(activeTab, option.value)}
                      className={cn(
                        'rounded-full border px-3 py-1.5 text-12 font-medium transition-colors',
                        f.wireProtocol === option.value
                          ? 'border-[var(--settings-input-border-focus)] text-[var(--settings-section-title)]'
                          : 'border-[var(--settings-input-border)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                      )}
                      style={
                        f.wireProtocol === option.value
                          ? { backgroundColor: 'var(--surface-elevated)' }
                          : undefined
                      }
                    >
                      {t(
                        activeTab !== 'codex' && option.value !== 'google-generative-ai'
                          ? `settings.providers.custom.wireProtocol.pi${
                              option.value === 'anthropic-messages'
                                ? 'Anthropic'
                                : option.value === 'openai-responses'
                                  ? 'Responses'
                                  : 'Chat'
                            }`
                          : option.labelKey,
                      )}
                    </button>
                  ))}
                </div>
                {activeTab !== 'claude-code' && (
                <span className="text-12 leading-snug text-[var(--text-tertiary)]">
                  {t(
                    activeTab === 'pi' && f.wireProtocol !== 'google-generative-ai'
                      ? `settings.providers.custom.wireProtocol.pi${
                          f.wireProtocol === 'anthropic-messages'
                            ? 'AnthropicHelp'
                            : f.wireProtocol === 'openai-chat'
                              ? 'ChatHelp'
                              : 'ResponsesHelp'
                        }`
                      : customProviderCodexWireProtocolOption(f.wireProtocol).helpKey,
                  )}
                </span>
                )}
              </div>
            )}

            {(editing || !onDetected) && !templateBound && activeTab !== 'pi' && f.wireProtocol !== 'google-generative-ai' && (
              <div className="flex flex-col gap-1.5">
                <FormField
                  id={fieldId(`${activeTab}:requestPath`)}
                  label={t('settings.providers.custom.fields.requestPath')}
                  error={errorFor(`${activeTab}:requestPath`)}
                  hint={t('settings.providers.custom.fields.requestPathHelp')}
                  reserveFeedback
                >
                  {(control) => (
                    <SettingsTextInput
                      {...control}
                      surface="ivory"
                      value={f.requestPath}
                      onChange={(v) => patch(activeTab, (x) => ({ ...x, requestPath: v }))}
                      placeholder={
                        f.wireProtocol === 'anthropic-messages'
                          ? '/v1/messages'
                          : customProviderCodexWireProtocolOption(f.wireProtocol).defaultRequestPath
                      }
                    />
                  )}
                </FormField>
              </div>
            )}

                <div className={cn('flex flex-col gap-3', simpleAdding && 'border-t border-[var(--border-default)] pt-4')}>
                  <div className="flex items-center gap-2">
                    <FieldLabel>{t('settings.providers.custom.fields.headers')}</FieldLabel>
                    {activeHeadersCanRemainSaved && (
                      <span
                        className="flex items-center gap-1 rounded-full px-2 py-0.5 text-11 font-medium"
                        style={{
                          backgroundColor: 'var(--settings-btn-secondary-bg)',
                          color: 'var(--settings-section-desc)',
                        }}
                      >
                        <Check size={11} strokeWidth={2.5} />
                        {t('settings.providers.custom.runtimeFill.values.configured')}
                      </span>
                    )}
                  </div>
                  {f.headers.map((h, i) => (
                    <div key={`${activeTab}:${rowId(h)}`} className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <FormField
                          id={fieldId(`${activeTab}:header:${rowId(h)}:name`)}
                          label={`${t('settings.providers.custom.fields.headerNamePlaceholder')} ${i + 1}`}
                          error={errorFor(`${activeTab}:header:${rowId(h)}:name`)}
                          hideLabel
                        >
                          {(control) => (
                            <SettingsTextInput
                              {...control}
                              surface="ivory"
                              value={h.name}
                              onChange={(v) =>
                                patch(activeTab, (x) => ({
                                  ...x,
                                  headers: x.headers.map((y, j) =>
                                    j === i ? { ...y, name: v, nameExplicit: true } : y,
                                  ),
                                }))
                              }
                              placeholder={t(
                                'settings.providers.custom.fields.headerNamePlaceholder',
                              )}
                            />
                          )}
                        </FormField>
                      </div>
                      <div className="min-w-0 flex-1">
                        <FormField
                          id={fieldId(`${activeTab}:header:${rowId(h)}:value`)}
                          label={`${t('settings.providers.custom.fields.headerValuePlaceholder')} ${i + 1}`}
                          error={errorFor(`${activeTab}:header:${rowId(h)}:value`)}
                          hideLabel
                        >
                          {(control) => (
                            <SettingsTextInput
                              {...control}
                              surface="ivory"
                              value={h.value}
                              onChange={(v) =>
                                patch(activeTab, (x) => ({
                                  ...x,
                                  headers: x.headers.map((y, j) =>
                                    j === i ? { ...y, value: v } : y,
                                  ),
                                }))
                              }
                              placeholder={t(
                                'settings.providers.custom.fields.headerValuePlaceholder',
                              )}
                            />
                          )}
                        </FormField>
                      </div>
                      <Tip
                        text={t('settings.providers.custom.fields.removeRow')}
                      >
                        <Button
                          variant="secondary"
                          size="lg"
                          type="button"
                          onClick={() => {
                            const next = f.headers[i + 1] ?? f.headers[i - 1];
                            const nextId = fieldId(
                              next
                                ? `${activeTab}:header:${rowId(next)}:name`
                                : `${activeTab}:add-header`,
                            );
                            patch(activeTab, (x) => ({
                              ...x,
                              headers: x.headers.filter((_, j) => j !== i),
                            }));
                            requestAnimationFrame(() => document.getElementById(nextId)?.focus());
                          }}
                          className="w-9 px-0"
                          aria-label={t('settings.providers.custom.fields.removeRow')}
                        >
                          <Trash2 size={16} />
                        </Button>
                      </Tip>
                    </div>
                  ))}
                  <Button data-settings-search-action="Add a custom request header row to this runtime draft"
                    variant="secondary"
                    size={simpleAdding ? 'md' : 'sm'}
                    tone={simpleAdding ? 'default' : 'quiet'}
                    compact={!simpleAdding}
                    type="button"
                    id={fieldId(`${activeTab}:add-header`)}
                    onClick={() => {
                      const row = { name: '', value: '' };
                      const nextId = fieldId(`${activeTab}:header:${rowId(row)}:name`);
                      patch(activeTab, (x) => ({ ...x, headers: [...x.headers, row] }));
                      requestAnimationFrame(() => document.getElementById(nextId)?.focus());
                    }}
                    className="self-start"
                  >
                    <Plus size={14} aria-hidden />
                    {t('settings.providers.custom.fields.addHeader')}
                  </Button>
                </div>

                {authMode !== 'oauth' && (!simpleAdding || f.models.some(model => model.mode === 'image_generation')) && (
                  <div className="flex flex-col gap-1.5 border-t border-[var(--border-default)] pt-3">
                    <label className="flex cursor-pointer items-center gap-2 text-13 text-[var(--settings-section-title)]">
                      <Checkbox data-settings-search-action="Make this runtime the OpenAI Images connection of the provider draft"
                        id={fieldId(`${activeTab}:image-api`)}
                        aria-describedby={fieldId(`${activeTab}:image-api-hint`)}
                        checked={f.imageApi === 'openai-images'}
                        onChange={(event) => {
                          const enabled = event.currentTarget.checked;
                          setRtSynced((prev) => Object.fromEntries(
                            Object.entries(prev).map(([agent, runtime]) => [agent, {
                              ...runtime,
                              imageApi: agent === activeTab && enabled
                                ? 'openai-images'
                                : enabled || agent === activeTab ? undefined : runtime.imageApi,
                            }]),
                          ) as Record<DialogAgentKind, RuntimeFields>);
                        }}
                      />
                      {t('settings.providers.custom.fields.openaiImages')}
                    </label>
                    <p
                      id={fieldId(`${activeTab}:image-api-hint`)}
                      className="text-12 leading-5 text-[var(--settings-section-desc)]"
                    >
                      {t('settings.providers.custom.fields.openaiImagesHint')}
                    </p>
                  </div>
                )}

                {!simpleAdding && authMode !== 'oauth' && (
                  <div className="flex flex-col gap-1.5 border-t border-[var(--border-default)] pt-3">
                    {([
                      ['xai-videos', 'video-api', t('settings.providers.custom.fields.xaiVideos'), t('settings.providers.custom.fields.xaiVideosHint')],
                      ['minimax-videos', 'minimax-video-api', t('settings.providers.custom.fields.minimaxVideos'), t('settings.providers.custom.fields.minimaxVideosHint')],
                      ['openai-videos', 'openai-video-api', t('settings.providers.custom.fields.openaiVideos'), t('settings.providers.custom.fields.openaiVideosHint')],
                    ] as const).map(([api, idSuffix, label, hint]) => (
                      <div key={api} className="flex flex-col gap-1.5">
                        <label className="flex cursor-pointer items-center gap-2 text-13 text-[var(--settings-section-title)]">
                          <Checkbox
                            data-settings-search-action="Choose this connection's video API inside the provider dialog; search entry providers.videoApi opens the providers panel"
                            id={fieldId(`${activeTab}:${idSuffix}`)}
                            aria-describedby={fieldId(`${activeTab}:${idSuffix}-hint`)}
                            checked={f.videoApi === api}
                            onChange={(event) => {
                              const enabled = event.currentTarget.checked;
                              setRtSynced((prev) => Object.fromEntries(
                                Object.entries(prev).map(([agent, runtime]) => [agent, {
                                  ...runtime,
                                  videoApi: agent === activeTab && enabled
                                    ? api
                                    : enabled || agent === activeTab ? undefined : runtime.videoApi,
                                }]),
                              ) as Record<DialogAgentKind, RuntimeFields>);
                            }}
                          />
                          {label}
                        </label>
                        <p
                          id={fieldId(`${activeTab}:${idSuffix}-hint`)}
                          className="text-12 leading-5 text-[var(--settings-section-desc)]"
                        >
                          {hint}
                        </p>
                      </div>
                    ))}
                  </div>
                )}

                {!simpleAdding && canShowImageGenerationAdvanced && (
                  <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
                    <button
                      type="button"
                      onClick={() => {
                        if (showImageGenerationAdvanced) resetImageGenerationHelp();
                        setShowImageGenerationAdvanced((open) => !open);
                      }}
                      aria-expanded={showImageGenerationAdvanced}
                      aria-controls="custom-provider-image-generation-advanced"
                      className="group flex w-full items-center justify-between gap-3 text-left"
                    >
                      <span className="text-13 font-medium text-[var(--settings-section-title)]">
                        {t('settings.providers.custom.fields.runtimeAdvanced')}
                      </span>
                      <ChevronDown
                        size={14}
                        aria-hidden
                        className={cn(
                          'shrink-0 text-[var(--text-tertiary)] transition-transform group-hover:text-[var(--text-primary)]',
                          showImageGenerationAdvanced && 'rotate-180',
                        )}
                      />
                    </button>
                    {showImageGenerationAdvanced && (
                      <div
                        id="custom-provider-image-generation-advanced"
                        className="flex min-h-11 items-center justify-between gap-3 rounded-lg bg-[var(--surface-elevated)] px-3 py-2.5"
                      >
                        <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[var(--settings-section-desc)]">
                          <Checkbox data-settings-search-action="Declare Codex image-generation support in the provider draft"
                            checked={f.supportsImageGeneration}
                            onChange={(event) => {
                              const supportsImageGeneration = event.currentTarget.checked;
                              patch('codex', (runtime) => ({
                                ...runtime,
                                supportsImageGeneration,
                              }));
                            }}
                          />
                          <span className="text-12 font-medium leading-5 text-[var(--settings-section-sublabel)]">
                            {t('settings.providers.custom.fields.runtimeSupportsImageGeneration')}
                          </span>
                        </label>
                        <Popover
                          open={showImageGenerationHelp}
                          onOpenChange={(open) => {
                            if (!open) closeImageGenerationHelp();
                          }}
                        >
                          <PopoverAnchor asChild>
                            <button
                              ref={imageGenerationHelpTriggerRef}
                              type="button"
                              aria-label={t(
                                'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
                              )}
                              aria-expanded={showImageGenerationHelp}
                              aria-controls="custom-provider-image-generation-help-card"
                              onPointerEnter={() => {
                                imageGenerationHelpPointerInsideRef.current = true;
                                if (imageGenerationHelpPointerPreviewSuppressedRef.current) return;
                                previewImageGenerationHelp();
                              }}
                              onPointerLeave={() => {
                                imageGenerationHelpPointerInsideRef.current = false;
                                scheduleImageGenerationHelpPointerLeave();
                              }}
                              onFocus={() => {
                                if (imageGenerationHelpFocusPreviewSuppressedRef.current) return;
                                setImageGenerationHelpFocused(true);
                              }}
                              onBlur={() => {
                                imageGenerationHelpFocusPreviewSuppressedRef.current = false;
                                setImageGenerationHelpFocused(false);
                              }}
                              onClick={() => {
                                if (imageGenerationHelpPinned) {
                                  dismissImageGenerationHelp(false);
                                  return;
                                }
                                cancelImageGenerationHelpPointerLeave();
                                imageGenerationHelpFocusPreviewSuppressedRef.current = false;
                                imageGenerationHelpPointerPreviewSuppressedRef.current = false;
                                setImageGenerationHelpPinned(true);
                              }}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                            >
                              <CircleHelp size={15} aria-hidden />
                            </button>
                          </PopoverAnchor>
                          <PopoverContent
                            id="custom-provider-image-generation-help-card"
                            side="top"
                            align="end"
                            sideOffset={8}
                            collisionPadding={12}
                            role={imageGenerationHelpPinned ? 'dialog' : 'tooltip'}
                            aria-label={t(
                              'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
                            )}
                            onOpenAutoFocus={(event) => event.preventDefault()}
                            onCloseAutoFocus={(event) => event.preventDefault()}
                            onPointerEnter={() => {
                              imageGenerationHelpPointerInsideRef.current = true;
                              if (imageGenerationHelpPointerPreviewSuppressedRef.current) return;
                              previewImageGenerationHelp();
                            }}
                            onPointerLeave={() => {
                              imageGenerationHelpPointerInsideRef.current = false;
                              scheduleImageGenerationHelpPointerLeave();
                            }}
                            onPointerDownOutside={(event) => {
                              if (
                                imageGenerationHelpTriggerRef.current?.contains(
                                  event.target as Node,
                                )
                              ) {
                                event.preventDefault();
                              }
                            }}
                            onFocusOutside={(event) => {
                              if (imageGenerationHelpPinned) event.preventDefault();
                            }}
                            className="w-72 max-w-[calc(100vw-2rem)] rounded-xl border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 text-12 text-[var(--text-secondary)]"
                          >
                            {renderImageGenerationHelpContent()}
                          </PopoverContent>
                        </Popover>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {authMode !== 'oauth' && (
              <div className="flex min-h-[32px] flex-wrap items-center gap-2.5 border-t border-[var(--border-default)] pt-4">
                    {!mediaOnly && <Button
                      variant="secondary"
                      size="sm"
                      compact
                      loading={test[activeTab].status === 'testing'}
                  type="button"
                  onClick={() => void handleTest()}
                  disabled={Object.values(test).some(value => value.status === 'testing')}
                    >
                      <Plug size={13} />
                      {t('settings.providers.custom.test.button')}
                    </Button>}

                {!mediaOnly && test[activeTab].status === 'ok' && (
                  <span
                    className="flex items-center gap-1 text-12"
                    style={{ color: 'var(--remote-status-ready)' }}
                  >
                    <Check size={13} strokeWidth={2.5} />
                    {t('settings.providers.custom.test.ok', { ms: test[activeTab].latencyMs ?? 0 })}
                  </span>
                )}
                {!mediaOnly && test[activeTab].status === 'fail' && (
                  <span className="text-12 text-[var(--error-fg)]">
                    {test[activeTab].decision === 'inconclusive'
                      ? t('settings.providers.custom.test.inconclusive')
                      : test[activeTab].decision === 'next'
                        ? t('settings.providers.custom.test.exhausted')
                        : t(test[activeTab].failureMessageKey ?? `providerError.${test[activeTab].code ?? 'UNKNOWN'}`)}
                    {test[activeTab].modelId && (
                      <span className="block break-all text-[var(--text-secondary)]">
                        {t('settings.providers.custom.test.model', { model: test[activeTab].modelId })}
                      </span>
                    )}
                  </span>
                )}
                {!mediaOnly && test[activeTab].status === 'testing' && (
                  <span role="status" className="text-12 text-[var(--text-secondary)]">{t('settings.providers.custom.test.testing')}</span>
                )}
                {!mediaOnly && test[activeTab].status === 'testing' && connectionTestRef.current && (
                  <Button variant="secondary" size="sm" compact type="button" onClick={() => {
                    cancelConnectionTest();
                    setTest(previous => ({ ...previous, [activeTab]: IDLE_TEST }));
                  }}>{t('settings.providers.custom.test.stop')}</Button>
                )}
                {!mediaOnly && simpleAdding && (
                  <span className="w-full text-12 text-[var(--text-secondary)]">{t('settings.providers.custom.test.costHint')}</span>
                )}
                {!mediaOnly && test[activeTab].status === 'fail' && Boolean(test[activeTab].attempts?.length) && (
                  <details className="w-full text-12 text-[var(--text-secondary)]">
                    <summary>{t('settings.providers.custom.test.details')}</summary>
                    <ul>{test[activeTab].attempts?.map(attempt => <li key={attempt.wireProtocol}>
                      {attempt.wireProtocol}: {t('providerError.' + (attempt.code ?? 'UNKNOWN'))}
                    </li>)}</ul>
                  </details>
                )}
                {mediaOnly && (
                  <span className="w-full text-12 text-[var(--text-secondary)]">
                    {t('settings.providers.connection.mediaOnlyTestHint')}
                  </span>
                )}
              </div>
            )}
          </div>
          </>}
        </div>

        <div className="flex shrink-0 flex-wrap justify-end gap-2.5 border-t border-[var(--border-default)] p-4">
          {piOnlyHintId && (
            <p id={piOnlyHintId} className="w-full text-12 leading-snug text-[var(--text-secondary)]">
              {t('settings.providers.connection.piOnlyHint', { edit: t('settings.providers.custom.editAria') })}
            </p>
          )}
          <Button
            variant="secondary"
            size="lg"
            disabled={saving}
            onClick={() => {
              if (!savingRef.current) onClose();
            }}
            palette="confirmation"
          >
            {t('settings.providers.custom.cancel')}
          </Button>
          <Button
            ref={saveButtonRef}
            data-settings-search-action="Save the current provider connection and selected models"
            aria-describedby={piOnlyHintId}
            variant={simpleAdding ? 'cta' : 'primary'}
            size="lg"
            loading={saving}
            disabled={Object.values(test).some(value => value.status === 'testing')}
            onClick={() => void handleSave()}
            palette={simpleAdding ? 'default' : 'confirmation'}
            className="min-w-[96px]"
          >
            {t(simpleAdding ? 'settings.providers.connection.saveProvider' : 'settings.providers.custom.save')}
          </Button>
        </div>
      </Dialog.Content>
      </Dialog.Portal>

      {picker && (
        <ModelPickerOverlay
          picker={picker}
          onChange={(next) => {
            setChildLayer((current) =>
              current?.kind === 'model-picker' ? { kind: 'model-picker', value: next } : current,
            );
          }}
          onConfirm={applyPicker}
          onClose={dismissTopmostLayer}
          returnFocusRef={modelPickerTriggerRef}
        />
      )}
      {runtimeFill && (
        <CustomProviderRuntimeFillOverlay
          state={runtimeFill}
          runtimeNames={
            Object.fromEntries(
              AGENTS.map((agent) => [agent, t(TAB_META[agent].labelKey)]),
            ) as Record<DialogAgentKind, string>
          }
          returnFocusRef={runtimeFillTriggerRef}
          onClose={dismissTopmostLayer}
          onContinue={continueRuntimeFill}
          onBack={() => setRuntimeFill((prev) => (prev ? { ...prev, stage: 'review' } : prev))}
          onToggleField={toggleRuntimeFillField}
          onApply={applyRuntimeFill}
        />
      )}
      {imageGenerationReloadConfirmation && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open && !savingRef.current) {
              imageGenerationReloadConfirmationRef.current = null;
              setImageGenerationReloadConfirmation(null);
            }
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal-nested" />
            <Dialog.Content
              aria-describedby="custom-provider-image-generation-reload-description"
              onPointerDownOutside={(event) => event.preventDefault()}
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                document.getElementById('custom-provider-image-generation-reload-primary')?.focus();
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                saveButtonRef.current?.focus();
              }}
              onEscapeKeyDown={(event) => {
                if (saving) event.preventDefault();
              }}
              className={cn(
                'modal-panel fixed inset-0 z-modal-nested m-auto flex h-fit max-h-[85vh] w-[520px] max-w-[calc(100vw-2rem)] flex-col p-4 outline-none',
              )}
            >
              <button
                type="button"
                aria-label={t('settings.providers.custom.imageGenerationReload.close')}
                disabled={saving}
                onClick={() => {
                  imageGenerationReloadConfirmationRef.current = null;
                  setImageGenerationReloadConfirmation(null);
                }}
                className="absolute right-3 top-3 rounded-full p-1.5 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50"
              >
                <X size={16} />
              </button>
              <Dialog.Title className="pr-9 text-lg font-medium text-[var(--confirm-title)]">
                {t('settings.providers.custom.imageGenerationReload.title')}
              </Dialog.Title>
              <Dialog.Description
                id="custom-provider-image-generation-reload-description"
                className="mt-2 whitespace-pre-line text-base leading-relaxed text-[var(--confirm-desc)]"
              >
                {t('settings.providers.custom.imageGenerationReload.description')}
              </Dialog.Description>
              <div className="mt-6 flex flex-wrap justify-end gap-2.5">
                <Button
                  variant="secondary"
                  size="lg"
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    imageGenerationReloadConfirmationRef.current = null;
                    setImageGenerationReloadConfirmation(null);
                  }}
                  className="min-w-[96px]"
                >
                  {t('settings.providers.custom.imageGenerationReload.cancel')}
                </Button>
                <Button data-settings-search-action="Interrupt running image generation and save this provider"
                  variant="primary"
                  size="lg"
                  tone="danger-solid"
                  loading={saving}
                  id="custom-provider-image-generation-reload-primary"
                  type="button"
                  disabled={saving}
                  onClick={() => void saveWithImageGenerationRestartPolicy('interrupt')}
                  className="min-w-[96px]"
                >
                  {t('settings.providers.custom.imageGenerationReload.interrupt')}
                </Button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </Dialog.Root>
  );
}

export function ModelPickerOverlay({
  picker,
  onChange,
  onConfirm,
  onClose,
  returnFocusRef,
}: {
  picker: ModelPickerState;
  onChange: (next: ModelPickerState) => void;
  onConfirm: () => void;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const q = picker.query.trim().toLowerCase();
  const filtered = q
    ? picker.models.filter(
        (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
      )
    : picker.models;
  const toggle = (id: string) => {
    const next = new Set(picker.selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange({ ...picker, selected: next });
  };
  const setAllFiltered = (on: boolean) => {
    const next = new Set(picker.selected);
    for (const m of filtered) {
      if (on) next.add(m.id);
      else next.delete(m.id);
    }
    onChange({ ...picker, selected: next });
  };
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay
          className={cn(
            'modal-scrim fixed inset-0 z-modal-raised',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <Dialog.Content
          ref={contentRef}
          aria-describedby="custom-provider-model-picker-description"
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (
              searchInputRef.current ??
              contentRef.current?.querySelector<HTMLInputElement>('input[type="checkbox"]') ??
              primaryButtonRef.current
            )?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocusRef.current?.focus();
          }}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal-raised -translate-x-1/2 -translate-y-1/2',
            'flex max-h-[72vh] w-[460px] max-w-[calc(100vw-2rem)] flex-col outline-none',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <div className="flex items-center px-5 pb-1 pt-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <Dialog.Title className="text-15 font-medium text-[var(--settings-section-title)]">
                {t('settings.providers.custom.fetch.pickerTitle', {
                  runtime: t(TAB_META[picker.agent].labelKey),
                })}
              </Dialog.Title>
              <Dialog.Description
                id="custom-provider-model-picker-description"
                className="text-12 text-[var(--text-tertiary)]"
              >
                {t('settings.providers.custom.fetch.pickerCount', {
                  selected: picker.selected.size,
                  total: picker.models.length,
                })}
              </Dialog.Description>
            </div>
          </div>
          <div className="flex flex-col gap-2 px-5 pt-2">
            {picker.models.length > 8 && (
              <SearchInput
                data-settings-search-action="Filter the fetched model list in the custom provider dialog"
                inputRef={searchInputRef}
                value={picker.query}
                onChange={(query) => onChange({ ...picker, query })}
                placeholder={t('settings.providers.custom.fetch.searchPlaceholder')}
                aria-label={t('settings.providers.custom.fetch.searchPlaceholder')}
              />
            )}
            <div className="flex items-center gap-3">
              <Button data-settings-search-action="Select every model in the filtered fetch list" variant="secondary" size="xs" tone="quiet" compact type="button" onClick={() => setAllFiltered(true)}>
                {t('settings.providers.custom.fetch.selectAll')}
              </Button>
              <Button data-settings-search-action="Clear every model in the filtered fetch list" variant="secondary" size="xs" tone="quiet" compact type="button" onClick={() => setAllFiltered(false)}>
                {t('settings.providers.custom.fetch.clearAll')}
              </Button>
            </div>
          </div>
          <div className="mt-2 flex-1 overflow-y-auto px-3 pb-2">
            {filtered.length === 0 ? (
              <div className="px-3 py-6 text-center text-13 text-[var(--text-tertiary)]">
                {t('settings.providers.custom.fetch.empty')}
              </div>
            ) : (
              filtered.map((m) => {
                const isSelected = picker.selected.has(m.id);
                return (
                  <label
                    key={m.id}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-[var(--settings-menu-bg-hover)]"
                  >
                    <Checkbox
                      data-settings-search-action="Choose whether this fetched model is added to the custom provider draft"
                      checked={isSelected}
                      onChange={() => toggle(m.id)}
                    />
                    <span className="min-w-0 flex-1 truncate text-13 text-[var(--settings-input-text)]">
                      {m.name}
                    </span>
                    {m.name !== m.id && (
                      <span className="max-w-[45%] truncate text-11 text-[var(--text-tertiary)]">
                        {m.id}
                      </span>
                    )}
                  </label>
                );
              })
            )}
          </div>
          <div className="flex justify-end gap-2.5 px-5 py-3.5">
            <Button variant="secondary" size="md" compact type="button" onClick={onClose}>
              {t('settings.providers.custom.cancel')}
            </Button>
            <Button
              variant="cta"
              size="md"
              compact
              ref={primaryButtonRef}
              data-settings-search-action="Confirm the model picker selection for the current provider draft"
              type="button"
              onClick={onConfirm}
            >
              {t('settings.providers.custom.fetch.confirm', { count: picker.selected.size })}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
