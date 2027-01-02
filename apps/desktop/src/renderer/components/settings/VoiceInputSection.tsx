import { usesMacProtectionOverride } from '../../../shared/macControlPermission';
import { DEFAULT_VOICE_INPUT_ASR_PROVIDER_CHAIN } from '../../../shared/voiceInputAsrProfiles';
import { voiceInputSettings } from './VoiceInputSection.settings-search';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SearchInput } from '@/components/ui/search-input';
import { Button } from '@/components/ui/button';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { VoiceConversationGlobalSettingsCard } from './VoiceConversationGlobalSettingsCard';
import { VoiceSpeakerFilterCard } from './VoiceSpeakerFilterCard';
import { VoiceOfflineAsrCard } from './VoiceOfflineAsrCard';
import { VoiceWakeWordCard } from './VoiceWakeWordCard';
import { useTranslation } from 'react-i18next';
import { useSettingsSearchParams } from './settingsSearchContext';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowUpRight, Check, ChevronDown, Copy, Keyboard, Loader2, Pencil, Plus, RotateCcw, Search, Sparkles, Trash2, Upload, X } from 'lucide-react';

import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { useAuth } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerIdCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_HINT, SETTINGS_ROW_LABEL_CLASS, SettingsBlock, SettingsCard, SettingsField, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { dictionaryTermKey } from '@cindy/voice-input-core';
import {
  DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS,
  MAX_VOICE_INPUT_REFINEMENT_INSTRUCTIONS_CHARS,
  MAX_VOICE_INPUT_DICTIONARY_CSV_BYTES,
  getVoiceInputSettings,
  mergeVoiceInputDictionaryCsvTerms,
  normalizeVoiceInputDictionaryEntryText,
  parseVoiceInputDictionaryCsv,
  suspendVoiceInputGlobalShortcut,
  syncVoiceInputGlobalShortcut,
  useVoiceInputSettings,
  type VoiceInputDictionaryEntry,
  type VoiceInputDictionaryEntrySource,
  type VoiceInputLanguage,
} from '@/hooks/useVoiceInputSettings';
import { getComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import type { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';
import { useVoiceInputUsageStats } from '@/hooks/useVoiceInputUsageStats';
import { useVoiceInputHistory } from '@/hooks/useVoiceInputHistory';
import {
  getAppShortcutCombos,
  getAppShortcutOverrides,
  getWaylandGlobalShortcutsStatus,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import {
  EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  formatWaylandTriggerDescription,
  type WaylandGlobalShortcutsStatus,
} from '../../../shared/waylandGlobalShortcuts';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { toast } from '@/lib/toast';
import {
  shortcutDefinitionsWithOverrides,
  getAppShortcutDefinition,
  type AppShortcutId,
} from '../../../shared/appShortcuts';
import {
  findVoiceInputAppShortcutConflict,
  type AppShortcutComboEntry,
} from '@/voice-input/appShortcutConflict';
import { findComposerVoiceInputConflict } from '@/voice-input/composerVoiceInputConflict';
import { shouldShowInputMonitoringBadge } from '@/voice-input/inputMonitoringBadge';
import {
  formatVoiceInputDictionaryAliasDraft,
  parseVoiceInputDictionaryAliasDraft,
  voiceInputDictionaryEntryMatches,
} from '@/voice-input/dictionaryEditor';
import {
  createVoiceInputModifierShortcut,
  createVoiceInputShortcutFromEvent,
  createVoiceInputShortcutFromMacNativeKeys,
  formatVoiceInputShortcut,
  getVoiceInputBareModifierCodeFromEvent,
  isBarePrintableVoiceInputShortcut,
  isStandaloneVoiceInputShortcutAllowed,
  isSystemReservedVoiceInputShortcut,
  isVoiceInputShortcutRelease,
  voiceInputShortcutNeedsMacNativeListener,
  type VoiceInputShortcut,
} from '@/voice-input/shortcut';
import { resolveVoiceInputReadinessRecovery } from '@/voice-input/readinessRecovery';
import { requestRendererMicrophonePermission } from '@/voice-input/startGuards';
import {
  canReuseVoiceInputCustomAsrCredential,
  isCustomHttpBatchAsrProtocol,
  MAX_CUSTOM_ASR_API_KEY_CHARS,
  MAX_CUSTOM_ASR_MODEL_CHARS,
  MAX_CUSTOM_ASR_WEBSOCKET_URL_CHARS,
  validateVoiceInputCustomAsrHttpUrl,
  validateVoiceInputCustomAsrWebsocketUrl,
  type VoiceInputCustomAsrProtocol,
} from '../../../shared/voiceInputCustomAsr';
import { formatVoiceInputAsrPerMinuteUsd } from '../../../shared/voiceInputAsrProfiles';
import type { VoiceInputConnectionTestFailureReason } from '../../../shared/voiceInputConnectionTest';
import appI18n from 'i18next';

const log = createLogger('VoiceInputSection');
const AUTO_MICROPHONE_VALUE = '__auto__';
const DICTIONARY_FILTERS = ['all', 'automatic', 'manual', 'candidates'] as const;
const HISTORY_PAGE_SIZE = 10;
const HISTORY_PAGE_INCREMENT = 20;

type DictionaryFilter = (typeof DICTIONARY_FILTERS)[number];
type VoiceInputSystemPermissions = ReturnType<typeof window.electronAPI.voiceInput.getSystemPermissionsCached>;
type VoiceInputPermissionSnapshot = VoiceInputSystemPermissions['microphone'];
type VoiceInputPermissionKind = 'microphone' | 'inputMonitoring' | 'accessibility';
type VoiceInputConnectionTestViewState =
  | { status: 'idle' }
  | { status: 'testing' }
  | { status: 'success' }
  | { status: 'error'; reason: VoiceInputConnectionTestFailureReason };

const VOICE_INPUT_CONNECTION_TEST_FAILURE_KEYS: Record<
  VoiceInputConnectionTestFailureReason,
  string
> = {
  'credentials-missing': 'settings.voiceInput.serviceSource.connectionTest.failure.credentialsMissing',
  'authentication-failed': 'settings.voiceInput.serviceSource.connectionTest.failure.authenticationFailed',
  'route-unavailable': 'settings.voiceInput.serviceSource.connectionTest.failure.routeUnavailable',
  timeout: 'settings.voiceInput.serviceSource.connectionTest.failure.timeout',
  network: 'settings.voiceInput.serviceSource.connectionTest.failure.network',
  'service-error': 'settings.voiceInput.serviceSource.connectionTest.failure.serviceError',
  'unsupported-provider': 'settings.voiceInput.serviceSource.connectionTest.failure.unsupportedProvider',
};

interface VoiceInputSelectOption<T extends string> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface VoiceInputSelectGroup<T extends string> {
  label?: string;
  options: ReadonlyArray<VoiceInputSelectOption<T>>;
}

interface VoiceInputSelectProps<T extends string> {
  'data-setting-id': string;
  value: T;
  options?: ReadonlyArray<VoiceInputSelectOption<T>>;
  groups?: ReadonlyArray<VoiceInputSelectGroup<T>>;
  onChange: (value: T) => void;
  ariaLabel: string;
  width?: 'md' | 'full';
  showSelectedDescription?: boolean;
}

interface VoiceInputCardProps {
  id?: string;
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}

interface VoiceInputInlineSettingRowProps {
  id?: string;
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}

interface VoiceInputCollapsibleTextareaProps {
  id: string;
  label: ReactNode;
  hint: ReactNode;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  value: string;
  onChange: (value: string) => Promise<boolean> | void;
  maxLength: number;
  rows: number;
  ariaLabel: string;
  placeholder: string;
  editLabel: string;
  collapseLabel: string;
  className?: string;
}

function deviceLabel(device: MediaDeviceInfo, unnamedLabel: string): string {
  return device.label.trim() || unnamedLabel;
}

function formatAudioDuration(totalMs: number): string {
  const totalSeconds = Math.max(0, Math.round(totalMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '$0.00';
  if (costUsd < 0.01) return '<$0.01';
  return `$${costUsd.toFixed(2)}`;
}

function dictionarySourceIcon(source: VoiceInputDictionaryEntrySource): ReactNode {
  if (source === 'automatic') return <Sparkles size={14} />;
  return <Keyboard size={14} />;
}

function formatHistoryTime(createdAt: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(createdAt));
  } catch {
    return new Date(createdAt).toLocaleString(appI18n.language);
  }
}

function VoiceInputSelect<T extends string>({
  'data-setting-id': settingId,
  value,
  options,
  groups,
  onChange,
  ariaLabel,
  width = 'full',
  showSelectedDescription = true,
}: VoiceInputSelectProps<T>) {
  const flatOptions = groups ? groups.flatMap((group) => group.options) : (options ?? []);
  const selectedOption = flatOptions.find((option) => option.value === value);
  const mapOption = (option: VoiceInputSelectOption<T>) => ({
    value: option.value,
    label: option.label,
    disabled: option.disabled,
    description: option.description,
    title: option.description,
  });

  return (
    <div className={cn('flex min-w-0 flex-col gap-1', width === 'md' ? 'w-[320px] max-w-full shrink-0' : 'w-full')}>
      <Select data-setting-id={settingId}
        label={ariaLabel}
        value={value}
        options={groups ? undefined : (options ?? []).map(mapOption)}
        groups={groups?.map((group) => ({
          label: group.label,
          options: group.options.map(mapOption),
        }))}
        onValueChange={(next) => onChange(next as T)}
        truncateOptions
        width="full"
      />
      {showSelectedDescription && selectedOption?.description ? (
        <p className={cn('px-3', SETTINGS_HINT)}>{selectedOption.description}</p>
      ) : null}
    </div>
  );
}

function VoiceInputCard({ id, title, action, children }: VoiceInputCardProps) {
  return (
    <SettingsSection id={id} headingLevel={3} title={title} action={action}>
      <SettingsCard>{children}</SettingsCard>
    </SettingsSection>
  );
}

function VoiceInputInlineSettingRow({
  id,
  label,
  hint,
  children,
  className,
}: VoiceInputInlineSettingRowProps) {
  return (
    <div
      id={id}
      className={cn(
        'grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(220px,320px)] sm:items-center',
        className,
      )}
    >
      <div className="flex flex-col gap-1">
        <p className={cn('min-w-0', SETTINGS_ROW_LABEL_CLASS)}>
          {label}
        </p>
        {hint ? (
          <p className={SETTINGS_HINT}>
            {hint}
          </p>
        ) : null}
      </div>

      <div className="min-w-0 sm:w-full sm:justify-self-end">{children}</div>
    </div>
  );
}

interface VoiceInputSectionProps {
  modelSelection: ReturnType<typeof useVoiceInputModelSelection>;
}

function VoiceInputServiceSourceCard({ modelSelection }: VoiceInputSectionProps) {
  const { t } = useTranslation();
  const customAsrUrlErrorId = useId();
  const { mode: appMode } = useAuth();
  const [searchParams, replaceSearchParams] = useSettingsSearchParams();
  const {
    ready,
    selection,
    defaultAsrProvider,
    asrProfiles,
    readiness,
    customAsrApiKeyConfigured,
    customAsrReusableProviders = [],
    saving,
    setServiceMode,
    setAsrProvider,
    saveCustomAsr,
    clearCustomAsrApiKey,
    resetToDefault,
  } = modelSelection;
  const [customAsrProtocol, setCustomAsrProtocol] = useState<VoiceInputCustomAsrProtocol>('openai-realtime');
  const [customAsrProviderId, setCustomAsrProviderId] = useState('');
  const [customAsrWebsocketUrl, setCustomAsrWebsocketUrl] = useState('');
  const [customAsrModel, setCustomAsrModel] = useState('');
  const [customAsrApiKey, setCustomAsrApiKey] = useState('');
  const [connectionTest, setConnectionTest] = useState<VoiceInputConnectionTestViewState>({ status: 'idle' });
  const connectionTestRequestRef = useRef(0);
  const customAsrFormDirtyRef = useRef(false);

  const localMode = appMode === 'local';
  const serviceMode: VoiceInputServiceModeData = localMode
    ? 'byok'
    : (selection?.serviceMode ?? 'cindy');
  const byok = serviceMode === 'byok';
  const customAsrSelected = selection?.asrProvider === 'custom-realtime-asr';
  const customAsrIsHttpBatch = isCustomHttpBatchAsrProtocol(customAsrProtocol);
  const customAsrReusingProvider = customAsrIsHttpBatch && Boolean(customAsrProviderId);
  const customAsrHasUnsavedChanges = customAsrSelected && (
    !selection?.customAsr
    || customAsrProtocol !== selection.customAsr.protocol
    || (customAsrIsHttpBatch ? customAsrProviderId : '') !== (selection.customAsr.providerId ?? '')
    || (customAsrReusingProvider ? '' : customAsrWebsocketUrl.trim()) !== (selection.customAsr.providerId ? '' : selection.customAsr.websocketUrl)
    || customAsrModel.trim() !== selection.customAsr.model
    || (!customAsrReusingProvider && Boolean(customAsrApiKey.trim()))
  );

  useEffect(() => {
    if (customAsrSelected && customAsrFormDirtyRef.current) return;
    customAsrFormDirtyRef.current = false;
    if (!selection?.customAsr) {
      setCustomAsrProtocol('openai-realtime');
      setCustomAsrProviderId('');
      setCustomAsrWebsocketUrl('');
      setCustomAsrModel('');
      setCustomAsrApiKey('');
      return;
    }
    setCustomAsrProtocol(selection.customAsr.protocol);
    setCustomAsrProviderId(selection.customAsr.providerId ?? '');
    setCustomAsrWebsocketUrl(selection.customAsr.websocketUrl);
    setCustomAsrModel(selection.customAsr.model);
    setCustomAsrApiKey('');
  }, [customAsrSelected, selection?.customAsr]);

  useEffect(() => {
    connectionTestRequestRef.current += 1;
    setConnectionTest({ status: 'idle' });
  }, [
    serviceMode,
    selection?.asrProvider,
    selection?.customAsr?.model,
    selection?.customAsr?.protocol,
    selection?.customAsr?.providerId,
    selection?.customAsr?.websocketUrl,
    customAsrApiKeyConfigured,
    customAsrProtocol,
    customAsrProviderId,
    customAsrWebsocketUrl,
    customAsrModel,
    customAsrApiKey,
  ]);

  const openProvidersTab = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'providers');
    replaceSearchParams(next);
  }, [searchParams, replaceSearchParams]);

  const openPersonalizationTab = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'personalization');
    replaceSearchParams(next);
  }, [searchParams, replaceSearchParams]);

  const isCindyAsrProfile = useCallback(
    (profile: { id: string; source?: 'cindy' | 'byok' | 'local' }) =>
      profile.source === 'cindy' || (!profile.source && profile.id.startsWith('litellm-')),
    [],
  );

  const defaultAsrProfile = useMemo(() => {
    if (defaultAsrProvider) {
      const matched = asrProfiles.find((profile) => profile.id === defaultAsrProvider);
      if (matched) return matched;
    }
    for (const provider of DEFAULT_VOICE_INPUT_ASR_PROVIDER_CHAIN) {
      const candidate = asrProfiles.find((profile) => profile.id === provider);
      if (candidate && candidate.mode !== 'batch-http' && isCindyAsrProfile(candidate)) return candidate;
    }
    return undefined;
  }, [asrProfiles, defaultAsrProvider, isCindyAsrProfile]);

  const defaultAsrName = defaultAsrProfile?.displayName ?? defaultAsrProfile?.model;

  const modeOptions = useMemo<ReadonlyArray<VoiceInputSelectOption<VoiceInputServiceModeData>>>(
    () =>
      voiceInputSettings.serviceSource.options
        .filter((option) => !localMode || option.value === 'byok')
        .map(({ value, labelKey, descriptionKey }) => ({
          value,
          label: t(labelKey),
          description:
            value === 'cindy' && !byok && defaultAsrName
              ? t('settings.voiceInput.serviceSource.optionDescriptions.cindyWithModel', {
                  model: defaultAsrName,
                })
              : t(descriptionKey),
        })),
    [byok, defaultAsrName, localMode, t],
  );

  const serviceSourceHint = useMemo(() => {
    if (localMode) return t('settings.voiceInput.serviceSource.localHint');
    if (!byok && defaultAsrName) {
      return t('settings.voiceInput.serviceSource.activeDefaultHint', { model: defaultAsrName });
    }
    return t('settings.voiceInput.serviceSource.hint');
  }, [byok, defaultAsrName, localMode, t]);

  const credentialSourceLabel = useCallback((profile: { id: string; auth: 'api-key' | 'codex' | 'local' }): string => {
    if (profile.auth === 'codex') return t('settings.voiceInput.serviceSource.credential.codexLogin');
    if (profile.id.startsWith('elevenlabs')) return t('settings.voiceInput.serviceSource.credential.elevenlabsKey');
    return t('settings.voiceInput.serviceSource.credential.gatewayKey');
  }, [t]);

  const asrGroups = useMemo<ReadonlyArray<VoiceInputSelectGroup<string>>>(() => {
    const cindyOptions: VoiceInputSelectOption<string>[] = [];
    const byokOptions: VoiceInputSelectOption<string>[] = [];
    const selectedProvider = selection?.asrProvider;
    const chainPriority = new Map<string, number>(
      DEFAULT_VOICE_INPUT_ASR_PROVIDER_CHAIN.map((provider, index) => [provider, index]),
    );
    const orderedProfiles = [...asrProfiles].sort((a, b) =>
      (chainPriority.get(a.id) ?? Number.MAX_SAFE_INTEGER)
      - (chainPriority.get(b.id) ?? Number.MAX_SAFE_INTEGER));

    for (const profile of orderedProfiles) {
      if (profile.mode === 'batch-http') continue;
      if (profile.id === 'openai-realtime-whisper' && selectedProvider !== profile.id) continue;

      if (isCindyAsrProfile(profile)) {
        const price = formatVoiceInputAsrPerMinuteUsd(profile.pricing);
        cindyOptions.push({
          value: profile.id,
          label: profile.displayName ?? profile.model,
          description: price
            ? t('settings.voiceInput.serviceSource.asr.cindyModelWithPrice', {
                model: profile.model,
                price,
              })
            : t('settings.voiceInput.serviceSource.asr.cindyModel', {
                model: profile.model,
              }),
        });
        continue;
      }

      const option: VoiceInputSelectOption<string> = {
        value: profile.id,
        label:
          profile.id === 'custom-realtime-asr'
            ? t('settings.voiceInput.serviceSource.customAsr.optionLabel')
            : (profile.displayName ?? profile.model),
        description:
          profile.id === 'custom-realtime-asr'
            ? t('settings.voiceInput.serviceSource.customAsr.optionDescription')
            : profile.id === 'openai-realtime-whisper'
              ? t('settings.voiceInput.serviceSource.credential.codexRealtimeUnsupported')
              : credentialSourceLabel(profile),
        disabled: profile.id === 'openai-realtime-whisper',
      };
      if (profile.id === 'custom-realtime-asr') {
        byokOptions.unshift(option);
      } else {
        byokOptions.push(option);
      }
    }

    const groups: VoiceInputSelectGroup<string>[] = [];
    if (cindyOptions.length > 0) {
      groups.push({
        label: providerDisplayName({ id: 'xd', name: 'Cindy AI' }, t),
        options: cindyOptions,
      });
    }
    if (byokOptions.length > 0) {
      groups.push({
        label: t('settings.voiceInput.serviceSource.asr.byokGroup'),
        options: byokOptions,
      });
    }
    return groups;
  }, [asrProfiles, credentialSourceLabel, isCindyAsrProfile, selection?.asrProvider, t]);

  const cannotRefineWithAuxiliary = Boolean(
    selection
    && selection.refinerProviderChainSource === 'configured'
    && selection.refinerProviderChain.length === 0,
  );

  const byokCredentialErrorText = useMemo(() => {
    if (!byok || !readiness || readiness.ok) return null;
    if (readiness.failureReason === 'custom-asr-config-missing') {
      return t('settings.voiceInput.serviceSource.credentialError.customAsrConfigMissing');
    }
    if (readiness.failureReason === 'custom-asr-key-missing') {
      return t('settings.voiceInput.serviceSource.credentialError.customAsrKeyMissing');
    }
    if (readiness.failureReason === 'custom-asr-provider-unavailable') {
      return t('settings.voiceInput.serviceSource.credentialError.customAsrProviderUnavailable');
    }
    if (readiness.failureReason === 'codex-realtime-unsupported') {
      return t('settings.voiceInput.serviceSource.credentialError.codexRealtimeUnsupported');
    }
    if (readiness.failureReason === 'local-asr-model-unavailable') {
      return t('voiceInputOverlay.localModelUnavailable');
    }
    if (readiness.auth === 'codex') return t('settings.voiceInput.serviceSource.credentialError.codexMissing');
    if (readiness.provider.startsWith('elevenlabs')) {
      return t('settings.voiceInput.serviceSource.credentialError.elevenlabsMissing');
    }
    return t('settings.voiceInput.serviceSource.credentialError.gatewayMissing');
  }, [byok, readiness, t]);

  const selectedReusableProvider = useMemo(
    () => (customAsrReusingProvider
      ? customAsrReusableProviders.find((entry) => entry.id === customAsrProviderId) ?? null
      : null),
    [customAsrProviderId, customAsrReusableProviders, customAsrReusingProvider],
  );
  const reusableProviderOptions = useMemo<ReadonlyArray<VoiceInputSelectOption<string>>>(() => {
    const options: VoiceInputSelectOption<string>[] = [
      {
        value: '',
        label: t('settings.voiceInput.serviceSource.customAsr.providerSource.standalone'),
        description: t('settings.voiceInput.serviceSource.customAsr.providerSource.standaloneHint'),
      },
    ];
    for (const provider of customAsrReusableProviders) {
      const description = !provider.supported
        ? t('settings.voiceInput.serviceSource.customAsr.providerSource.unsupported')
        : !provider.credentialConfigured
          ? t('settings.voiceInput.serviceSource.customAsr.providerSource.missingKey')
          : provider.baseUrl;
      options.push({
        value: provider.id,
        label: provider.name,
        description,
        disabled: !provider.supported,
      });
    }
    if (
      customAsrProviderId
      && !customAsrReusableProviders.some((entry) => entry.id === customAsrProviderId)
    ) {
      options.push({
        value: customAsrProviderId,
        label: customAsrProviderId,
        description: t('settings.voiceInput.serviceSource.customAsr.providerSource.unavailable'),
        disabled: true,
      });
    }
    return options;
  }, [customAsrProviderId, customAsrReusableProviders, t]);

  const customAsrUrlValidationError = customAsrReusingProvider
    ? null
    : customAsrIsHttpBatch
      ? validateVoiceInputCustomAsrHttpUrl(customAsrWebsocketUrl)
      : validateVoiceInputCustomAsrWebsocketUrl(customAsrWebsocketUrl);
  const customAsrUrlInvalid = !customAsrReusingProvider
    && Boolean(customAsrWebsocketUrl.trim() && customAsrUrlValidationError);
  const customAsrEndpointRequiresNewKey = !customAsrReusingProvider
    && customAsrApiKeyConfigured
    && customAsrUrlValidationError === null
    && !canReuseVoiceInputCustomAsrCredential(
      selection?.customAsr?.providerId ? undefined : selection?.customAsr?.websocketUrl,
      customAsrWebsocketUrl,
    );
  const customAsrCanSave = Boolean(customAsrModel.trim()) && (
    customAsrReusingProvider
      ? Boolean(selectedReusableProvider?.supported && selectedReusableProvider.credentialConfigured)
      : (customAsrUrlValidationError === null
        && (!customAsrEndpointRequiresNewKey || Boolean(customAsrApiKey.trim())))
  );
  const credentialRecoveryInVoiceSettings = customAsrSelected
    || readiness?.failureReason === 'codex-realtime-unsupported'
    || Boolean(byok && readiness && !readiness.ok
      && resolveVoiceInputReadinessRecovery(readiness, 'byok').settingsTab === 'voice-input');

  const handleSaveCustomAsr = useCallback(async () => {
    const saved = await saveCustomAsr(
      customAsrReusingProvider
        ? {
            protocol: customAsrProtocol,
            websocketUrl: '',
            model: customAsrModel,
            providerId: customAsrProviderId,
          }
        : {
            protocol: customAsrProtocol,
            websocketUrl: customAsrWebsocketUrl,
            model: customAsrModel,
          },
      customAsrReusingProvider ? undefined : customAsrApiKey,
    );
    if (saved) {
      customAsrFormDirtyRef.current = false;
      setCustomAsrApiKey('');
    }
  }, [
    customAsrApiKey,
    customAsrModel,
    customAsrProtocol,
    customAsrProviderId,
    customAsrReusingProvider,
    customAsrWebsocketUrl,
    saveCustomAsr,
  ]);

  const handleTestConnection = useCallback(async () => {
    const requestId = connectionTestRequestRef.current + 1;
    connectionTestRequestRef.current = requestId;
    setConnectionTest({ status: 'testing' });
    try {
      const result = await window.electronAPI.voiceInput.testConnection();
      if (connectionTestRequestRef.current !== requestId) return;
      setConnectionTest(result.ok
        ? { status: 'success' }
        : { status: 'error', reason: result.reason });
    } catch {
      if (connectionTestRequestRef.current !== requestId) return;
      setConnectionTest({ status: 'error', reason: 'service-error' });
    }
  }, []);

  const connectionTestBusy = connectionTest.status === 'testing';
  const connectionTestDisabled = saving || connectionTestBusy || customAsrHasUnsavedChanges;

  const customized = !localMode && Boolean(selection?.serviceModeConfigured);

  return (
    <VoiceInputCard
      title={t('settings.voiceInput.sections.serviceSource')}
      action={
        customized ? (
          <Button data-settings-search-action="Restore the voice service configuration"
            variant="secondary"
            size="sm"
            compact
            type="button"
            disabled={saving}
            onClick={() => void resetToDefault()}
          >
            <RotateCcw size={14} aria-hidden />
            {t('settings.voiceInput.serviceSource.reset')}
          </Button>
        ) : undefined
      }
    >
      <SettingsRow
        id={voiceInputSettings.serviceSource.targetId}
        wrap
        title={t(voiceInputSettings.serviceSource.titleKey)}
        hint={serviceSourceHint}
        trailing={
          <VoiceInputSelect data-setting-id={voiceInputSettings.serviceSource.id}
            value={serviceMode}
            options={modeOptions}
            onChange={(value) => void setServiceMode(value)}
            ariaLabel={t('settings.voiceInput.serviceSource.ariaLabel')}
            width="md"
            showSelectedDescription={false}
          />
        }
      />

      {ready && byok ? (
        <>
          <SettingsRow
            id={voiceInputSettings.asr.targetId}
            wrap
            title={
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0">{t(voiceInputSettings.asr.titleKey)}</span>
                <Button data-settings-search-action="Test the configured voice service connection"
                  variant="secondary"
                  size="sm"
                  compact
                  loading={connectionTestBusy}
                  type="button"
                  disabled={connectionTestDisabled}
                  onClick={() => void handleTestConnection()}
                  title={
                    customAsrHasUnsavedChanges
                      ? t('settings.voiceInput.serviceSource.connectionTest.saveBeforeTest')
                      : undefined
                  }
                  className="shrink-0"
                >
                  {t('settings.voiceInput.serviceSource.connectionTest.action')}
                </Button>
              </span>
            }
            hint={t(voiceInputSettings.asr.descriptionKey)}
            trailing={
              <VoiceInputSelect data-setting-id={voiceInputSettings.asr.id}
                value={selection?.asrProvider ?? ''}
                groups={asrGroups}
                onChange={(value) => void setAsrProvider(value)}
                ariaLabel={t('settings.voiceInput.serviceSource.asr.ariaLabel')}
                width="md"
              />
            }
          />

          {connectionTest.status !== 'idle' || customAsrSelected ? (
          <SettingsBlock className="flex flex-col gap-4">
            {connectionTest.status === 'error' ? (
              <ErrorNotice
                role="alert"
                aria-live="polite"
                message={t(VOICE_INPUT_CONNECTION_TEST_FAILURE_KEYS[connectionTest.reason])}
              />
            ) : connectionTest.status !== 'idle' ? (
              <div
                role="status"
                aria-live="polite"
                className={cn(
                  'flex items-center gap-2 rounded-lg border px-3 py-2 text-12 leading-[1.4]',
                  'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-section-sublabel)]',
                )}
              >
                {connectionTest.status === 'success' ? <Check size={13} aria-hidden /> : null}
                {connectionTest.status === 'testing' ? (
                  <span className="inline-flex animate-spin motion-reduce:animate-none" aria-hidden>
                    <Loader2 size={13} />
                  </span>
                ) : null}
                <span>
                  {connectionTest.status === 'testing'
                    ? t('settings.voiceInput.serviceSource.connectionTest.testingStatus')
                    : t('settings.voiceInput.serviceSource.connectionTest.success')}
                </span>
              </div>
            ) : null}

            {customAsrSelected ? (
              <div className="flex flex-col gap-3 rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] p-3.5">
                <p className="text-12 leading-[1.45] text-[var(--settings-section-sublabel)]">
                  {t(customAsrIsHttpBatch
                    ? 'settings.voiceInput.serviceSource.customAsr.httpBatchNotice'
                    : 'settings.voiceInput.serviceSource.customAsr.notice')}
                </p>

                <VoiceInputInlineSettingRow
                  id={voiceInputSettings.customAsrProtocol.targetId}
                  label={t(voiceInputSettings.customAsrProtocol.titleKey)}
                  hint={t(voiceInputSettings.customAsrProtocol.descriptionKey)}
                >
                  <VoiceInputSelect data-setting-id={voiceInputSettings.customAsrProtocol.id}
                    value={customAsrProtocol}
                    options={voiceInputSettings.customAsrProtocol.options.map(({ value, labelKey }) => ({value, label: t(labelKey)}))}
                    onChange={(value) => {
                      customAsrFormDirtyRef.current = true;
                      setCustomAsrProtocol(value as VoiceInputCustomAsrProtocol);
                      if (!isCustomHttpBatchAsrProtocol(value as VoiceInputCustomAsrProtocol)) {
                        setCustomAsrProviderId('');
                      }
                    }}
                    ariaLabel={t('settings.voiceInput.serviceSource.customAsr.protocol.ariaLabel')}
                  />
                </VoiceInputInlineSettingRow>

                {customAsrIsHttpBatch ? (
                  <VoiceInputInlineSettingRow
                    label={t('settings.voiceInput.serviceSource.customAsr.providerSource.label')}
                    hint={t('settings.voiceInput.serviceSource.customAsr.providerSource.hint')}
                  >
                    <VoiceInputSelect
                      data-setting-id={voiceInputSettings.voiceInput.id}
                      value={customAsrProviderId}
                      options={reusableProviderOptions}
                      onChange={(value) => {
                        customAsrFormDirtyRef.current = true;
                        setCustomAsrProviderId(value);
                        if (value) setCustomAsrApiKey('');
                      }}
                      ariaLabel={t('settings.voiceInput.serviceSource.customAsr.providerSource.ariaLabel')}
                    />
                  </VoiceInputInlineSettingRow>
                ) : null}

                {customAsrReusingProvider ? (
                  selectedReusableProvider && selectedReusableProvider.supported && selectedReusableProvider.credentialConfigured ? (
                    <p className="text-12 leading-[1.45] text-[var(--settings-section-sublabel)]">
                      {t('settings.voiceInput.serviceSource.customAsr.providerSource.activeEndpoint', {
                        baseUrl: selectedReusableProvider.baseUrl,
                      })}
                    </p>
                  ) : (
                    <ErrorNotice
                      role="alert"
                      aria-live="polite"
                      message={t(
                        !selectedReusableProvider
                          ? 'settings.voiceInput.serviceSource.customAsr.providerSource.unavailable'
                          : !selectedReusableProvider.supported
                            ? 'settings.voiceInput.serviceSource.customAsr.providerSource.unsupported'
                            : 'settings.voiceInput.serviceSource.customAsr.providerSource.missingKey',
                      )}
                    />
                  )
                ) : (
                  <>
                    <VoiceInputInlineSettingRow
                      id={voiceInputSettings.customAsrWebsocketUrl.targetId}
                      label={t(customAsrIsHttpBatch
                        ? 'settings.voiceInput.serviceSource.customAsr.httpUrl.label'
                        : voiceInputSettings.customAsrWebsocketUrl.titleKey)}
                      hint={t(customAsrIsHttpBatch
                        ? 'settings.voiceInput.serviceSource.customAsr.httpUrl.hint'
                        : voiceInputSettings.customAsrWebsocketUrl.descriptionKey)}
                    >
                      <input data-setting-id={voiceInputSettings.customAsrWebsocketUrl.id}
                        type="url"
                        value={customAsrWebsocketUrl}
                        aria-invalid={customAsrUrlInvalid || undefined}
                        aria-describedby={customAsrUrlInvalid ? customAsrUrlErrorId : undefined}
                        onChange={(event) => {
                          customAsrFormDirtyRef.current = true;
                          setCustomAsrWebsocketUrl(event.target.value);
                        }}
                        placeholder={t(customAsrIsHttpBatch
                          ? 'settings.voiceInput.serviceSource.customAsr.httpUrl.placeholder'
                          : 'settings.voiceInput.serviceSource.customAsr.websocketUrl.placeholder')}
                        maxLength={MAX_CUSTOM_ASR_WEBSOCKET_URL_CHARS}
                        spellCheck={false}
                        autoComplete="off"
                        className={cn(
                          'h-9 w-full rounded-full border px-3 text-13 outline-none transition-colors',
                          'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
                          'placeholder:text-[var(--settings-input-placeholder)]',
                          'focus:border-[var(--settings-input-border-focus)]',
                        )}
                      />
                    </VoiceInputInlineSettingRow>
                    {customAsrUrlInvalid ? (
                      <p
                        id={customAsrUrlErrorId}
                        role="alert"
                        className="text-12 text-[var(--error-fg)]"
                      >
                        {t(customAsrIsHttpBatch
                          ? 'settings.voiceInput.serviceSource.customAsr.httpUrl.invalid'
                          : 'settings.voiceInput.serviceSource.customAsr.websocketUrl.invalid')}
                      </p>
                    ) : null}
                  </>
                )}

                <VoiceInputInlineSettingRow
                  id={voiceInputSettings.customAsrModel.targetId}
                  label={t(voiceInputSettings.customAsrModel.titleKey)}
                  hint={t(voiceInputSettings.customAsrModel.descriptionKey)}
                >
                  <input data-setting-id={voiceInputSettings.customAsrModel.id}
                    type="text"
                    value={customAsrModel}
                    onChange={(event) => {
                      customAsrFormDirtyRef.current = true;
                      setCustomAsrModel(event.target.value);
                    }}
                    placeholder={t(customAsrIsHttpBatch
                      ? 'settings.voiceInput.serviceSource.customAsr.model.httpPlaceholder'
                      : 'settings.voiceInput.serviceSource.customAsr.model.placeholder')}
                    maxLength={MAX_CUSTOM_ASR_MODEL_CHARS}
                    spellCheck={false}
                    autoComplete="off"
                    className={cn(
                      'h-9 w-full rounded-full border px-3 text-13 outline-none transition-colors',
                      'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
                      'placeholder:text-[var(--settings-input-placeholder)]',
                      'focus:border-[var(--settings-input-border-focus)]',
                    )}
                  />
                </VoiceInputInlineSettingRow>

                {!customAsrReusingProvider ? (
                  <VoiceInputInlineSettingRow
                    id={voiceInputSettings.customAsrApiKey.targetId}
                    label={t(voiceInputSettings.customAsrApiKey.titleKey)}
                    hint={t(customAsrEndpointRequiresNewKey
                      ? 'settings.voiceInput.serviceSource.customAsr.apiKey.endpointChangedHint'
                      : customAsrApiKeyConfigured
                        ? 'settings.voiceInput.serviceSource.customAsr.apiKey.savedHint'
                        : 'settings.voiceInput.serviceSource.customAsr.apiKey.hint')}
                  >
                    <input data-setting-id={voiceInputSettings.customAsrApiKey.id}
                      type="password"
                      value={customAsrApiKey}
                      onChange={(event) => {
                        customAsrFormDirtyRef.current = true;
                        setCustomAsrApiKey(event.target.value);
                      }}
                      placeholder={t(customAsrEndpointRequiresNewKey
                        ? 'settings.voiceInput.serviceSource.customAsr.apiKey.placeholder'
                        : customAsrApiKeyConfigured
                          ? 'settings.voiceInput.serviceSource.customAsr.apiKey.savedPlaceholder'
                          : 'settings.voiceInput.serviceSource.customAsr.apiKey.placeholder')}
                      maxLength={MAX_CUSTOM_ASR_API_KEY_CHARS}
                      spellCheck={false}
                      autoComplete="new-password"
                      className={cn(
                        'h-9 w-full rounded-full border px-3 text-13 outline-none transition-colors',
                        'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
                        'placeholder:text-[var(--settings-input-placeholder)]',
                        'focus:border-[var(--settings-input-border-focus)]',
                      )}
                    />
                  </VoiceInputInlineSettingRow>
                ) : null}

                <div className="flex flex-wrap justify-end gap-2">
                  {customAsrReusingProvider ? (
                    <Button
                      data-settings-search-action="Open model providers"
                      variant="secondary"
                      size="md"
                      compact
                      type="button"
                      onClick={openProvidersTab}
                    >
                      {t('settings.voiceInput.serviceSource.manageProviders')}
                    </Button>
                  ) : null}
                  {!customAsrReusingProvider && customAsrApiKeyConfigured ? (
                    <Button data-setting-id={voiceInputSettings.voiceInput.id}
                      variant="secondary"
                      size="md"
                      compact
                      type="button"
                      disabled={saving}
                      onClick={() => void clearCustomAsrApiKey()}
                    >
                      {t('settings.voiceInput.serviceSource.customAsr.apiKey.clear')}
                    </Button>
                  ) : null}
                  <Button data-setting-id={voiceInputSettings.voiceInput.id}
                    variant="cta"
                    size="md"
                    compact
                    loading={saving}
                    type="button"
                    disabled={saving || !customAsrCanSave}
                    onClick={() => void handleSaveCustomAsr()}
                  >
                    {t('settings.voiceInput.serviceSource.customAsr.save')}
                  </Button>
                </div>
              </div>
            ) : null}

          </SettingsBlock>
          ) : null}

          <SettingsRow
            wrap
            title={t('settings.voiceInput.serviceSource.refiner.label')}
            hint={
              cannotRefineWithAuxiliary
                ? t('settings.voiceInput.serviceSource.refiner.cannotRefine')
                : t('settings.voiceInput.serviceSource.refiner.followHint')
            }
            trailing={
              <div className="flex items-center justify-end gap-2">
                <span className="text-12 leading-[1.4] text-[var(--settings-section-sublabel)]">
                  {t('settings.voiceInput.serviceSource.refiner.followAuxiliary')}
                </span>
                <Button data-settings-search-action="Open auxiliary-model settings"
                  variant="secondary"
                  size="md"
                  compact
                  type="button"
                  onClick={openPersonalizationTab}
                  className="shrink-0"
                >
                  {t('settings.voiceInput.serviceSource.refiner.openAuxiliary')}
                </Button>
              </div>
            }
          />

          {byokCredentialErrorText ? (
            <SettingsBlock>
              <ErrorNotice
                message={byokCredentialErrorText}
                actions={
                  !credentialRecoveryInVoiceSettings && (
                    <Button data-settings-search-action="Open provider connection settings" size="sm" compact onClick={openProvidersTab}>
                      {t('settings.voiceInput.serviceSource.manageProviders')}
                    </Button>
                  )
                }
              />
            </SettingsBlock>
          ) : null}
        </>
      ) : null}
    </VoiceInputCard>
  );
}

function VoiceInputPermissionBadge({
  label,
  granted,
  onGrant,
  tooltip,
}: {
  label: string;
  granted: boolean;
  onGrant: () => void;
  tooltip?: ReactNode;
}) {
  const { t } = useTranslation();
  const labelText = granted
    ? t('settings.voiceInput.permissions.granted')
    : t('settings.voiceInput.permissions.grant');
  const className = cn(
    'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full text-11 font-medium leading-none transition-colors',
    granted
      ? 'border border-transparent bg-transparent px-0 text-[var(--settings-section-sublabel)]'
      : 'border border-[var(--settings-btn-secondary-border)] bg-[var(--settings-btn-secondary-bg)] px-2 text-[var(--settings-btn-secondary-text)]',
    granted ? 'hover:text-[var(--settings-section-title)]' : null,
    !granted ? 'hover:bg-[var(--settings-btn-secondary-hover-bg)]' : null,
  );
  const children = granted ? (
    <>
      <span className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-section-title)]">
        <Check size={10} strokeWidth={2.4} className="text-[var(--status-success)]" />
      </span>
      {labelText}
    </>
  ) : (
    labelText
  );
  const content = granted ? (
    <button data-settings-search-action="Request the displayed system permission"
      type="button"
      onClick={onGrant}
      aria-label={`${label}: ${labelText}`}
      className={className}
    >
      {children}
    </button>
  ) : (
    <Button data-settings-search-action="Request the displayed system permission"
      variant="secondary"
      size="xs"
      compact
      onClick={onGrant}
      aria-label={label + ': ' + labelText}
    >
      {labelText}
    </Button>
  );

  if (!tooltip) return content;

  return (
    <Tip text={tooltip} side="top" contentClassName="max-w-[320px] break-normal text-left">
      <span className="inline-flex">{content}</span>
    </Tip>
  );
}

function normalizeVoiceInputSystemPermissions(
  raw: Partial<VoiceInputSystemPermissions> | null | undefined,
): VoiceInputSystemPermissions {
  const notRequired: VoiceInputPermissionSnapshot = { ok: true, status: 'not-required' };
  const unknown = (error: string): VoiceInputPermissionSnapshot => ({
    ok: false,
    status: 'unknown',
    error,
  });

  return {
    microphone: raw?.microphone ?? unknown('Microphone permission status is unavailable.'),
    inputMonitoring: raw?.inputMonitoring ?? (
      window.electronAPI.platform === 'darwin'
        ? unknown('Input Monitoring permission status is unavailable.')
        : notRequired
    ),
    accessibility: raw?.accessibility ?? (
      window.electronAPI.platform === 'darwin'
        ? unknown('Accessibility permission status is unavailable.')
        : notRequired
    ),
  };
}

const VOICE_INPUT_TEXTAREA_SAVE_DELAY_MS = 600;

function expectedPersistedRefinementInstructions(draft: string, maxLength: number): string {
  const normalized = draft.replace(/\r\n?/g, '\n').slice(0, maxLength);
  return normalized.trim().length > 0 ? normalized : DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS;
}

function VoiceInputCollapsibleTextarea({
  id,
  label,
  hint,
  expanded,
  onExpandedChange,
  value,
  onChange,
  maxLength,
  rows,
  ariaLabel,
  placeholder,
  editLabel,
  collapseLabel,
  className,
}: VoiceInputCollapsibleTextareaProps) {
  const [draft, setDraft] = useState(value);
  const ownerRef = useRef(getDataOwnerGeneration());
  const ownerRevokedRef = useRef(false);
  const draftRef = useRef(value);
  const persistedValueRef = useRef(value);
  const hasUnsavedEditRef = useRef(false);
  const isComposingRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const saveAttemptRef = useRef(0);
  const inFlightSaveRef = useRef<Promise<void> | null>(null);
  const inFlightTargetRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);
  const maxLengthRef = useRef(maxLength);
  maxLengthRef.current = maxLength;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const isOwnerCurrent = useCallback(() => {
    if (ownerRevokedRef.current) return false;
    if (!isDataOwnerIdCurrent(ownerRef.current)) {
      ownerRevokedRef.current = true;
      return false;
    }
    return true;
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const clearSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  useEffect(() => subscribeDataOwnerGeneration(() => {
    if (isOwnerCurrent()) return;
    clearSaveTimer();
    hasUnsavedEditRef.current = false;
  }), [clearSaveTimer, isOwnerCurrent]);

  const flushDraft = useCallback((reason: 'debounce' | 'blur' | 'commit'): Promise<void> => {
    clearSaveTimer();
    if (!isOwnerCurrent()) {
      hasUnsavedEditRef.current = false;
      return Promise.resolve();
    }
    if (reason === 'debounce' && isComposingRef.current) return Promise.resolve();
    if (reason !== 'debounce') {
      isComposingRef.current = false;
    }
    if (!hasUnsavedEditRef.current) {
      return inFlightSaveRef.current ?? Promise.resolve();
    }
    const next = draftRef.current;
    if (reason === 'debounce' && next.trim().length === 0) return Promise.resolve();
    hasUnsavedEditRef.current = false;
    const committedBaseline =
      inFlightSaveRef.current !== null && inFlightTargetRef.current !== null
        ? inFlightTargetRef.current
        : persistedValueRef.current;
    if (next === committedBaseline) {
      return inFlightSaveRef.current ?? Promise.resolve();
    }
    const attemptId = ++saveAttemptRef.current;
    inFlightTargetRef.current = next;
    let saveOutcome: Promise<boolean>;
    try {
      saveOutcome = Promise.resolve(onChangeRef.current(next)).then(
        (saved) => saved !== false,
        () => false,
      );
    } catch {
      saveOutcome = Promise.resolve(false);
    }
    const pending = saveOutcome.then((saved) => {
      if (saveAttemptRef.current !== attemptId) return;
      inFlightSaveRef.current = null;
      inFlightTargetRef.current = null;
      if (!isOwnerCurrent()) {
        hasUnsavedEditRef.current = false;
        return;
      }
      if (!saved) {
        hasUnsavedEditRef.current = draftRef.current !== persistedValueRef.current;
        return;
      }
      if (!isMountedRef.current || hasUnsavedEditRef.current || isComposingRef.current) return;
      if (
        reason !== 'debounce' &&
        next.trim().length === 0 &&
        persistedValueRef.current === DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS &&
        draftRef.current === next
      ) {
        draftRef.current = persistedValueRef.current;
        setDraft(persistedValueRef.current);
        return;
      }
      if (
        draftRef.current !== persistedValueRef.current &&
        persistedValueRef.current === expectedPersistedRefinementInstructions(next, maxLengthRef.current)
      ) {
        draftRef.current = persistedValueRef.current;
        setDraft(persistedValueRef.current);
      }
    });
    inFlightSaveRef.current = pending;
    return pending;
  }, [clearSaveTimer, isOwnerCurrent]);

  const scheduleSave = useCallback(() => {
    clearSaveTimer();
    if (!isOwnerCurrent() || isComposingRef.current) return;
    if (draftRef.current.trim().length === 0) return;
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushDraft('debounce');
    }, VOICE_INPUT_TEXTAREA_SAVE_DELAY_MS);
  }, [clearSaveTimer, flushDraft, isOwnerCurrent]);

  useEffect(() => {
    persistedValueRef.current = value;
    if (
      !isOwnerCurrent() ||
      hasUnsavedEditRef.current ||
      isComposingRef.current
    ) {
      return;
    }
    if (inFlightSaveRef.current !== null) {
      if (
        inFlightTargetRef.current === null ||
        value !== expectedPersistedRefinementInstructions(inFlightTargetRef.current, maxLength)
      ) {
        return;
      }
    }
    if (draftRef.current !== value) {
      draftRef.current = value;
      setDraft(value);
    }
  }, [value, maxLength, isOwnerCurrent]);

  useEffect(() => {
    if (!expanded) return;
    return () => {
      void flushDraft('commit');
    };
  }, [expanded, flushDraft]);

  useEffect(() => {
    const handleUnloadFlush = () => {
      void flushDraft('commit');
    };
    window.addEventListener('pagehide', handleUnloadFlush);
    window.addEventListener('beforeunload', handleUnloadFlush);
    const unsubscribeQuitFlush = window.electronAPI?.voiceInput?.onFlushPendingSettings?.(
      () => flushDraft('commit'),
    );
    return () => {
      window.removeEventListener('pagehide', handleUnloadFlush);
      window.removeEventListener('beforeunload', handleUnloadFlush);
      unsubscribeQuitFlush?.();
      void flushDraft('commit');
    };
  }, [flushDraft]);

  const applyDraft = useCallback((next: string, composing: boolean) => {
    draftRef.current = next;
    setDraft(next);
    if (!isOwnerCurrent()) {
      hasUnsavedEditRef.current = false;
      clearSaveTimer();
      return;
    }
    const committedBaseline =
      inFlightSaveRef.current !== null && inFlightTargetRef.current !== null
        ? inFlightTargetRef.current
        : persistedValueRef.current;
    hasUnsavedEditRef.current = next !== committedBaseline;
    if (composing || isComposingRef.current) {
      clearSaveTimer();
      return;
    }
    if (hasUnsavedEditRef.current) {
      scheduleSave();
    } else {
      clearSaveTimer();
    }
  }, [clearSaveTimer, isOwnerCurrent, scheduleSave]);

  return (
    <SettingsField
      className={className}
      title={label}
      hint={hint}
      action={(
        <button data-settings-search-action="Expand or collapse the text editor"
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => onExpandedChange(!expanded)}
          className={cn(
            'flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-12 font-medium transition-colors',
            'border border-[var(--settings-btn-secondary-border)]',
            'bg-[var(--settings-btn-secondary-bg)] text-[var(--settings-btn-secondary-text)]',
            'hover:bg-[var(--settings-btn-secondary-hover-bg)]',
          )}
        >
          <span>{expanded ? collapseLabel : editLabel}</span>
          <ChevronDown
            size={14}
            className={cn('transition-transform', expanded && 'rotate-180')}
          />
        </button>
      )}
    >
      {expanded ? (
        <textarea data-setting-id={voiceInputSettings.refinementInstructionsLabel.id}
          id={id}
          value={draft}
          onCompositionStart={() => {
            isComposingRef.current = true;
            clearSaveTimer();
          }}
          onCompositionEnd={(event) => {
            isComposingRef.current = false;
            applyDraft(event.currentTarget.value, false);
          }}
          onChange={(event) => {
            const composing = 'isComposing' in event.nativeEvent && Boolean(event.nativeEvent.isComposing);
            applyDraft(event.currentTarget.value, composing);
          }}
          onBlur={() => {
            void flushDraft('blur');
          }}
          maxLength={maxLength}
          rows={rows}
          aria-label={ariaLabel}
          placeholder={placeholder}
          className={cn(
            'min-h-[128px] w-full resize-y rounded-lg px-4 py-3',
            'border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
            'text-13 leading-[1.45] text-[var(--settings-input-text)]',
            'placeholder:text-[var(--settings-input-placeholder)]',
            'outline-none transition-colors',
            'hover:border-[var(--settings-input-border-focus)] focus-visible:border-[var(--settings-input-border-focus)]',
          )}
        />
      ) : null}
    </SettingsField>
  );
}

export function VoiceInputSection({ modelSelection }: VoiceInputSectionProps) {
  const { entry: searchEntry, activation } = useSettingsSearchNavigation();
  const { t, i18n } = useTranslation();
  const supportsGlobalShortcutSetting =
    window.electronAPI.voiceInput?.supportsGlobalShortcut ?? (window.electronAPI.platform !== 'linux');
  const waylandGlobalShortcutsJson = useSyncExternalStore(subscribeAppShortcuts, () =>
    JSON.stringify(
      typeof getWaylandGlobalShortcutsStatus === 'function'
        ? getWaylandGlobalShortcutsStatus()
        : EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
    ),
  );
  const waylandGlobalShortcuts = useMemo(
    () => JSON.parse(waylandGlobalShortcutsJson) as WaylandGlobalShortcutsStatus,
    [waylandGlobalShortcutsJson],
  );
  const isLinuxWaylandShortcut =
    !supportsGlobalShortcutSetting &&
    window.electronAPI.platform === 'linux' &&
    waylandGlobalShortcuts.isWayland;
  const waylandPortalAvailable = isLinuxWaylandShortcut && waylandGlobalShortcuts.portalAvailable;
  const waylandVoiceTrigger = formatWaylandTriggerDescription(
    waylandGlobalShortcuts.triggers['voice-input'],
  );
  const waylandVoiceBound =
    Boolean(waylandVoiceTrigger) ||
    waylandGlobalShortcuts.boundShortcuts?.['voice-input'] === true;
  const waylandVoicePortalShortcutId = `${waylandGlobalShortcuts.appId || 'cindy'}:voice-input`;
  const showWaylandHyprlandBindHint =
    waylandPortalAvailable &&
    waylandGlobalShortcuts.isHyprland === true &&
    waylandVoiceBound &&
    !waylandVoiceTrigger;
  const waylandConfigureAttemptRef = useRef(0);
  const handleConfigureWaylandShortcuts = useCallback(async () => {
    const configure = window.electronAPI.appShortcuts?.configureWaylandGlobalShortcuts;
    if (!configure) return;
    const attemptId = waylandConfigureAttemptRef.current + 1;
    waylandConfigureAttemptRef.current = attemptId;
    try {
      const result = await configure();
      if (waylandConfigureAttemptRef.current !== attemptId) return;
      if (!result.ok && !result.cancelled) {
        toast.error(t('settings.shortcuts.errors.saveFailed'));
      }
    } catch (error) {
      if (waylandConfigureAttemptRef.current !== attemptId) return;
      log.warn('configureWaylandGlobalShortcuts failed', error);
      toast.error(t('settings.shortcuts.errors.saveFailed'));
    }
  }, [t]);
  const supportsSystemAudioMuteSetting =
    window.electronAPI.platform === 'darwin' ||
    window.electronAPI.platform === 'win32' ||
    window.electronAPI.platform === 'linux';
  const {
    settings,
    setLanguage,
    setMicrophoneDeviceId,
    setMuteSystemAudio,
    setPlayInteractionSound,
    setFastActivationEnabled,
    setRefinementEnabled,
    setRefinementInstructions,
    setAutoDictionaryEnabled,
    setDictionarySyncEnabled,
    resetDictionarySyncEnabled,
    setSpeakerFilterEnabled,
    setOfflineAsrEnabled,
    setOfflineAsrAlwaysLocal,
    setWakeWordEnabled,
    setWakeWordContinuousMode,
    setWakeWordSensitivity,
    setSpeakerFilterStrictness,
    resetSpeakerFilterStrictness,
    addDictionaryEntry: addDictionarySettingEntry,
    importDictionaryEntries: importDictionarySettingEntries,
    promoteDictionaryCandidate: promoteDictionarySettingCandidate,
    deleteDictionaryCandidate: deleteDictionarySettingCandidate,
    editDictionaryEntry: editDictionarySettingEntry,
    deleteDictionaryEntry: deleteDictionarySettingEntry,
    setShortcut,
  } = useVoiceInputSettings();
  const { stats, cost, reset: resetUsageStats } = useVoiceInputUsageStats();
  const { entries: historyEntries, deleteEntry: deleteHistoryEntry } = useVoiceInputHistory();
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [recordingShortcutPreview, setRecordingShortcutPreview] = useState<VoiceInputShortcut | null>(null);
  const [fnRecordingBlocked, setFnRecordingBlocked] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [historyVisibleCount, setHistoryVisibleCount] = useState(HISTORY_PAGE_SIZE);
  const [expandedHistoryDiffIds, setExpandedHistoryDiffIds] = useState<Record<string, boolean>>({});
  const [refinementRulesExpanded, setRefinementRulesExpanded] = useState(false);
  const [customDictionaryExpanded, setCustomDictionaryExpanded] = useState(false);
  useLayoutEffect(() => {
    if (searchEntry?.id === 'settings.voiceInput.refinement.instructions.label') setRefinementRulesExpanded(true);
    if (searchEntry?.id === 'settings.voiceInput.refinement.dictionary.label') setCustomDictionaryExpanded(true);
    if (searchEntry?.id === 'settings.voiceInput.history.label') setHistoryExpanded(true);
  }, [searchEntry, activation]);
  const [dictionaryFilter, setDictionaryFilter] = useState<DictionaryFilter>('all');
  const [dictionarySearchExpanded, setDictionarySearchExpanded] = useState(false);
  const [dictionarySearch, setDictionarySearch] = useState('');
  const [addingDictionaryEntry, setAddingDictionaryEntry] = useState(false);
  const [newDictionaryEntryText, setNewDictionaryEntryText] = useState('');
  const [editingDictionaryEntryId, setEditingDictionaryEntryId] = useState<string | null>(null);
  const [editingDictionaryEntryText, setEditingDictionaryEntryText] = useState('');
  const [editingDictionaryEntryAliases, setEditingDictionaryEntryAliases] = useState('');
  const [permissions, setPermissions] = useState<VoiceInputSystemPermissions>(() =>
    normalizeVoiceInputSystemPermissions(window.electronAPI.voiceInput.getSystemPermissionsCached())
  );
  const lastPermissionRefreshAtRef = useRef(0);
  const permissionRefreshTimerRef = useRef<number | null>(null);
  const shortcutButtonRef = useRef<HTMLButtonElement | null>(null);
  const dictionaryCsvInputRef = useRef<HTMLInputElement | null>(null);
  const dictionarySearchInputRef = useRef<HTMLInputElement | null>(null);
  const newDictionaryEntryInputRef = useRef<HTMLInputElement | null>(null);
  const editingDictionaryEntryInputRef = useRef<HTMLInputElement | null>(null);
  const pendingModifierShortcutCodeRef = useRef<string | null>(null);
  const pendingKeyboardShortcutRef = useRef<VoiceInputShortcut | null>(null);
  const shortcutSuspendPromiseRef = useRef<Promise<void> | null>(null);
  const shortcutSubmissionRef = useRef(0);
  const shortcutCommitPromiseRef = useRef<Promise<void> | null>(null);
  const recordingSessionRef = useRef(0);
  const nativeFnShortcutActiveRef = useRef(false);
  const nativeFnComboSeenRef = useRef(false);
  const externalDictionaryLearningSupported = window.electronAPI.platform === 'darwin';

  const refreshPermissions = useCallback(async () => {
    lastPermissionRefreshAtRef.current = Date.now();
    try {
      setPermissions(normalizeVoiceInputSystemPermissions(await window.electronAPI.voiceInput.getSystemPermissions()));
    } catch {
      setPermissions(normalizeVoiceInputSystemPermissions(window.electronAPI.voiceInput.getSystemPermissionsCached()));
    }
  }, []);

  const schedulePermissionRefresh = useCallback((options?: { immediate?: boolean }) => {
    if (options?.immediate) {
      if (permissionRefreshTimerRef.current !== null) {
        window.clearTimeout(permissionRefreshTimerRef.current);
        permissionRefreshTimerRef.current = null;
      }
      void refreshPermissions();
      return;
    }
    const elapsed = Date.now() - lastPermissionRefreshAtRef.current;
    const delayMs = Math.max(0, 5_000 - elapsed);
    if (permissionRefreshTimerRef.current !== null) {
      window.clearTimeout(permissionRefreshTimerRef.current);
      permissionRefreshTimerRef.current = null;
    }
    if (delayMs === 0) {
      void refreshPermissions();
      return;
    }
    permissionRefreshTimerRef.current = window.setTimeout(() => {
      permissionRefreshTimerRef.current = null;
      void refreshPermissions();
    }, delayMs);
  }, [refreshPermissions]);

  const requestPermission = useCallback(async (kind: VoiceInputPermissionKind) => {
    try {
      if (kind === 'microphone' && !permissions.microphone.ok) {
        const result = await requestRendererMicrophonePermission();
        if (result.ok) return;
        if (result.status === 'device-unavailable') {
          toast.error(t('settings.voiceInput.microphone.errors.deviceUnavailable'));
          return;
        }
      }
      const voice = window.electronAPI.voiceInput;
      const opened = kind === 'microphone' ? await voice.openMicrophoneSettings()
        : kind === 'inputMonitoring' ? await voice.openInputMonitoringSettings()
        : await voice.openAccessibilitySettings();
      if (!opened.ok) toast.error(t('settings.voiceInput.permissions.openFailed'));
    } catch {
      toast.error(t('settings.voiceInput.permissions.openFailed'));
    } finally {
      window.setTimeout(() => {
        void refreshPermissions();
      }, 800);
    }
  }, [permissions.microphone.ok, refreshPermissions, t]);

  useEffect(() => {
    void refreshPermissions();
    const handleFocus = () => {
      schedulePermissionRefresh({ immediate: true });
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
      if (permissionRefreshTimerRef.current !== null) {
        window.clearTimeout(permissionRefreshTimerRef.current);
        permissionRefreshTimerRef.current = null;
      }
    };
  }, [refreshPermissions, schedulePermissionRefresh]);

  useEffect(() => {
    if (!dictionarySearchExpanded) return;
    dictionarySearchInputRef.current?.focus();
  }, [dictionarySearchExpanded]);

  useEffect(() => {
    if (!addingDictionaryEntry) return;
    newDictionaryEntryInputRef.current?.focus();
  }, [addingDictionaryEntry]);

  useEffect(() => {
    if (!editingDictionaryEntryId) return;
    editingDictionaryEntryInputRef.current?.focus();
  }, [editingDictionaryEntryId]);

  const handleCopyHistoryEntry = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast.success(t('settings.voiceInput.history.toast.copied'));
      } catch {
        toast.error(t('settings.voiceInput.history.toast.copyFailed'));
      }
    },
    [t],
  );

  const shortcutLabel = useMemo(() => {
    if (recordingShortcut) {
      return recordingShortcutPreview
        ? formatVoiceInputShortcut(recordingShortcutPreview)
        : t('settings.voiceInput.shortcut.recording');
    }
    return formatVoiceInputShortcut(settings.shortcut) || t('settings.voiceInput.shortcut.none');
  }, [recordingShortcut, recordingShortcutPreview, settings.shortcut, t]);
  const shortcutNeedsKeyboardListenerPermission = useMemo(
    () => voiceInputShortcutNeedsMacNativeListener(settings.shortcut, window.electronAPI.platform),
    [settings.shortcut],
  );
  const shortcutAwaitingInputMonitoring =
    shortcutNeedsKeyboardListenerPermission && permissions.inputMonitoring.status === 'denied';

  const translateRef = useRef(t);
  translateRef.current = t;

  const startFnKeyCapture = useCallback(async (isCancelled: () => boolean): Promise<void> => {
    if (window.electronAPI.platform !== 'darwin') return;
    const result = await window.electronAPI.voiceInput
      .startModifierShortcutRecording()
      .catch((error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'failed' as const,
      }));
    if (isCancelled()) return;
    if (!result.ok && result.errorCode === 'superseded') return;
    const permissionBlocked = !result.ok && result.errorCode === 'permission';
    setFnRecordingBlocked(permissionBlocked);
    if (result.ok || permissionBlocked) return;
    const translate = translateRef.current;
    toast.error(result.errorCode === 'failed'
      ? translate('settings.voiceInput.shortcut.toast.listenerUnavailable')
      : translate('settings.voiceInput.shortcut.toast.recordingFailed', { error: result.error }));
  }, []);

  const inputMonitoringGrantedRef = useRef(permissions.inputMonitoring.ok);
  useEffect(() => {
    const granted = permissions.inputMonitoring.ok;
    const justGranted = granted && !inputMonitoringGrantedRef.current;
    inputMonitoringGrantedRef.current = granted;
    if (!justGranted) return;
    if (recordingShortcut) {
      let cancelled = false;
      void startFnKeyCapture(() => cancelled);
      return () => {
        cancelled = true;
      };
    }
    if (!shortcutNeedsKeyboardListenerPermission) return;
    let cancelled = false;
    void (async () => {
      const result = await syncVoiceInputGlobalShortcut(settings.shortcut);
      if (cancelled || result.ok) return;
      if (result.errorCode === 'permission' || result.errorCode === 'superseded') return;
      toast.error(translateRef.current('settings.voiceInput.shortcut.toast.listenerUnavailable'));
    })();
    return () => {
      cancelled = true;
    };
  }, [
    permissions.inputMonitoring.ok,
    recordingShortcut,
    settings.shortcut,
    shortcutNeedsKeyboardListenerPermission,
    startFnKeyCapture,
  ]);

  const showAppShortcutConflict = useCallback(
    (conflictId: AppShortcutId) => {
      const def = getAppShortcutDefinition(conflictId);
      toast.error(t('settings.shortcuts.errors.conflict', {
        name: t(def.labelKey, { defaultValue: def.id }),
      }));
    },
    [t],
  );

  const showComposerVoiceConflict = useCallback(() => {
    toast.error(t('settings.shortcuts.errors.composerVoiceConflict'));
  }, [t]);

  const hasComposerVoiceConflict = useCallback(
    (shortcut: VoiceInputShortcut | null): boolean =>
      findComposerVoiceInputConflict(
        getComposerSendShortcutPreference(),
        shortcut,
        window.electronAPI?.platform,
      ) !== null,
    [],
  );

  const commitRecordedShortcut = useCallback(
    (shortcut: VoiceInputShortcut | null) => {
      const submission = (shortcutSubmissionRef.current += 1);
      const isStaleSubmission = (): boolean => shortcutSubmissionRef.current !== submission;
      const commit = (async () => {
        await shortcutSuspendPromiseRef.current;
        const result = await setShortcut(shortcut);
        if (isStaleSubmission()) return;
        if (!result.ok && result.errorCode === 'superseded') return;
        if (!result.ok && result.conflict === 'composer-voice-input') {
          showComposerVoiceConflict();
          if (shortcut) setRecordingShortcutPreview(shortcut);
          return;
        }
        if (!result.ok) {
          toast.error(result.errorCode === 'failed'
            ? t('settings.voiceInput.shortcut.toast.listenerUnavailable')
            : t('settings.voiceInput.shortcut.toast.registrationFailed', { error: result.error }));
          if (shortcut) setRecordingShortcutPreview(shortcut);
          return;
        }
        setRecordingShortcutPreview(null);
        setRecordingShortcut(false);
        if (result.pendingInputMonitoring) {
          toast.info(t('settings.voiceInput.shortcut.toast.pendingInputMonitoring'));
          try {
            await window.electronAPI.voiceInput.requestInputMonitoringPermission();
          } catch (error) {
            log.warn('input monitoring permission request failed:', extractIpcError(error)?.code ?? error);
          }
          schedulePermissionRefresh({ immediate: true });
        }
      })();
      shortcutCommitPromiseRef.current = commit;
      void commit.finally(() => {
        if (shortcutCommitPromiseRef.current === commit) shortcutCommitPromiseRef.current = null;
      });
    },
    [schedulePermissionRefresh, setShortcut, showComposerVoiceConflict, t],
  );

  const getAppShortcutEntries = useCallback((): AppShortcutComboEntry[] => {
    const overrides = getAppShortcutOverrides();
    return shortcutDefinitionsWithOverrides(overrides).filter(
      (def) => !(def.yieldsToUserBindings && overrides[def.id] === undefined),
    ).map((def) => ({
      id: def.id,
      combos: getAppShortcutCombos(def.id),
    }));
  }, []);

  const handleShortcutKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (!recordingShortcut) return;
      event.preventDefault();
      event.stopPropagation();

      if (event.key === 'Escape') {
        pendingModifierShortcutCodeRef.current = null;
        pendingKeyboardShortcutRef.current = null;
        nativeFnShortcutActiveRef.current = false;
        nativeFnComboSeenRef.current = false;
        setRecordingShortcutPreview(null);
        setRecordingShortcut(false);
        return;
      }
      if (event.key === 'Backspace' || event.key === 'Delete') {
        pendingModifierShortcutCodeRef.current = null;
        pendingKeyboardShortcutRef.current = null;
        nativeFnShortcutActiveRef.current = false;
        nativeFnComboSeenRef.current = false;
        setRecordingShortcutPreview(null);
        commitRecordedShortcut(null);
        return;
      }

      if (nativeFnShortcutActiveRef.current || event.nativeEvent.getModifierState?.('Fn')) {
        nativeFnShortcutActiveRef.current = true;
        return;
      }

      const bareModifierCode = getVoiceInputBareModifierCodeFromEvent(event.nativeEvent);
      if (bareModifierCode) {
        pendingModifierShortcutCodeRef.current = bareModifierCode;
        pendingKeyboardShortcutRef.current = null;
        setRecordingShortcutPreview(createVoiceInputModifierShortcut(bareModifierCode));
        return;
      }

      const shortcut = createVoiceInputShortcutFromEvent(event.nativeEvent);
      if (!shortcut) return;
      if (!isStandaloneVoiceInputShortcutAllowed(shortcut)) {
        toast.error(
          t(
            isBarePrintableVoiceInputShortcut(shortcut)
              ? 'settings.voiceInput.shortcut.toast.fnUnavailable'
              : 'settings.voiceInput.shortcut.toast.needsModifier',
          ),
        );
        return;
      }
      if (isSystemReservedVoiceInputShortcut(shortcut)) {
        toast.error(t('settings.voiceInput.shortcut.toast.systemReserved'));
        return;
      }
      if (hasComposerVoiceConflict(shortcut)) {
        showComposerVoiceConflict();
        return;
      }
      const conflictId = findVoiceInputAppShortcutConflict(shortcut, getAppShortcutEntries(), getAppShortcutOverrides());
      if (conflictId) {
        showAppShortcutConflict(conflictId);
        return;
      }
      pendingModifierShortcutCodeRef.current = null;
      pendingKeyboardShortcutRef.current = shortcut;
      setRecordingShortcutPreview(shortcut);
    },
    [
      commitRecordedShortcut,
      getAppShortcutEntries,
      hasComposerVoiceConflict,
      recordingShortcut,
      showAppShortcutConflict,
      showComposerVoiceConflict,
      t,
    ],
  );

  const handleShortcutKeyUp = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (!recordingShortcut) return;
      event.preventDefault();
      event.stopPropagation();

      const pendingKeyboardShortcut = pendingKeyboardShortcutRef.current;
      if (nativeFnShortcutActiveRef.current || pendingKeyboardShortcut?.modifiers.fn) {
        return;
      }
      if (pendingKeyboardShortcut && isVoiceInputShortcutRelease(event.nativeEvent, pendingKeyboardShortcut)) {
        pendingKeyboardShortcutRef.current = null;
        pendingModifierShortcutCodeRef.current = null;
        nativeFnShortcutActiveRef.current = false;
        nativeFnComboSeenRef.current = false;
        setRecordingShortcutPreview(null);
        commitRecordedShortcut(pendingKeyboardShortcut);
        return;
      }

      const bareModifierCode = getVoiceInputBareModifierCodeFromEvent(event.nativeEvent);
      if (!bareModifierCode || pendingModifierShortcutCodeRef.current !== bareModifierCode) return;

      const shortcut = createVoiceInputModifierShortcut(bareModifierCode);
      if (!shortcut) return;
      pendingModifierShortcutCodeRef.current = null;
      pendingKeyboardShortcutRef.current = null;
      nativeFnShortcutActiveRef.current = false;
      nativeFnComboSeenRef.current = false;
      setRecordingShortcutPreview(null);
      commitRecordedShortcut(shortcut);
    },
    [commitRecordedShortcut, recordingShortcut],
  );

  const handleNativeModifierShortcutKeys = useCallback(
    (payload: { keys: string[] }) => {
      if (!recordingShortcut) return;
      const keys = Array.isArray(payload.keys) ? payload.keys : [];
      const fnDown = keys.includes('Fn');
      const nativeShortcut = createVoiceInputShortcutFromMacNativeKeys(keys);

      if (!fnDown) {
        if (!nativeFnShortcutActiveRef.current) return;
        const shortcut = pendingKeyboardShortcutRef.current ??
          (pendingModifierShortcutCodeRef.current ? createVoiceInputModifierShortcut(pendingModifierShortcutCodeRef.current) : null);
        nativeFnShortcutActiveRef.current = false;
        nativeFnComboSeenRef.current = false;
        pendingModifierShortcutCodeRef.current = null;
        pendingKeyboardShortcutRef.current = null;
        setRecordingShortcutPreview(null);
        if (shortcut) {
          if (hasComposerVoiceConflict(shortcut)) {
            showComposerVoiceConflict();
            return;
          }
          const conflictId = findVoiceInputAppShortcutConflict(shortcut, getAppShortcutEntries(), getAppShortcutOverrides());
          if (conflictId) {
            showAppShortcutConflict(conflictId);
            return;
          }
          commitRecordedShortcut(shortcut);
        }
        return;
      }

      nativeFnShortcutActiveRef.current = true;

      if (nativeShortcut?.trigger === 'keyboard') {
        nativeFnComboSeenRef.current = true;
        pendingModifierShortcutCodeRef.current = null;
        pendingKeyboardShortcutRef.current = nativeShortcut;
        setRecordingShortcutPreview(nativeShortcut);
        return;
      }

      if (nativeShortcut?.trigger === 'modifier' && !nativeFnComboSeenRef.current && !pendingKeyboardShortcutRef.current) {
        pendingModifierShortcutCodeRef.current = nativeShortcut.code;
        pendingKeyboardShortcutRef.current = null;
        setRecordingShortcutPreview(nativeShortcut);
        return;
      }

      if (nativeFnComboSeenRef.current && pendingKeyboardShortcutRef.current) {
        setRecordingShortcutPreview(pendingKeyboardShortcutRef.current);
        return;
      }

      nativeFnComboSeenRef.current = true;
      pendingModifierShortcutCodeRef.current = null;
      pendingKeyboardShortcutRef.current = null;
      setRecordingShortcutPreview(null);
    },
    [
      commitRecordedShortcut,
      getAppShortcutEntries,
      hasComposerVoiceConflict,
      recordingShortcut,
      showAppShortcutConflict,
      showComposerVoiceConflict,
    ],
  );

  useEffect(() => {
    if (!recordingShortcut) return;
    shortcutButtonRef.current?.focus();
  }, [recordingShortcut]);

  useEffect(() => {
    if (!recordingShortcut || window.electronAPI.platform !== 'darwin') return;
    const unsubscribe = window.electronAPI.voiceInput.onModifierShortcutKeys(handleNativeModifierShortcutKeys);
    return () => {
      unsubscribe();
      nativeFnShortcutActiveRef.current = false;
      nativeFnComboSeenRef.current = false;
    };
  }, [handleNativeModifierShortcutKeys, recordingShortcut]);

  useEffect(() => {
    if (recordingShortcut) return;
    pendingModifierShortcutCodeRef.current = null;
    pendingKeyboardShortcutRef.current = null;
    nativeFnShortcutActiveRef.current = false;
    nativeFnComboSeenRef.current = false;
    setRecordingShortcutPreview(null);
    setFnRecordingBlocked(false);
  }, [recordingShortcut]);

  useEffect(() => {
    if (!recordingShortcut) return;
    document.body.dataset.appShortcutRecording = '1';
    window.electronAPI.appShortcuts.setRecording(true);
    const recordingSession = (recordingSessionRef.current += 1);
    let cancelled = false;
    const suspendPromise = suspendVoiceInputGlobalShortcut().then(() => {
      if (cancelled) return;
      return startFnKeyCapture(() => cancelled);
    });
    shortcutSuspendPromiseRef.current = suspendPromise;
    return () => {
      cancelled = true;
      shortcutSuspendPromiseRef.current = null;
      delete document.body.dataset.appShortcutRecording;
      window.electronAPI.appShortcuts.setRecording(false);
      void window.electronAPI.voiceInput.stopModifierShortcutRecording();
      const restoreRegistration = (): void => {
        if (recordingSessionRef.current !== recordingSession) return;
        void syncVoiceInputGlobalShortcut(getVoiceInputSettings().shortcut);
      };
      const pendingCommit = shortcutCommitPromiseRef.current;
      if (pendingCommit) {
        void pendingCommit.then(restoreRegistration, restoreRegistration);
      } else {
        restoreRegistration();
      }
    };
  }, [recordingShortcut, startFnKeyCapture]);

  useEffect(() => () => {
    shortcutSubmissionRef.current += 1;
  }, []);

  useEffect(() => {
    if (!settings.refinementEnabled) {
      setRefinementRulesExpanded(false);
      setCustomDictionaryExpanded(false);
      setDictionarySearchExpanded(false);
      setDictionarySearch('');
      setAddingDictionaryEntry(false);
      setNewDictionaryEntryText('');
      setEditingDictionaryEntryId(null);
      setEditingDictionaryEntryText('');
    }
  }, [settings.refinementEnabled]);

  const refreshMicrophones = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setMicrophones([]);
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setMicrophones(devices.filter((device) => device.kind === 'audioinput'));
    } catch {
      setMicrophones([]);
    }
  }, []);

  useEffect(() => {
    void refreshMicrophones();
    if (!navigator.mediaDevices?.addEventListener) return;
    navigator.mediaDevices.addEventListener('devicechange', refreshMicrophones);
    return () => navigator.mediaDevices.removeEventListener('devicechange', refreshMicrophones);
  }, [refreshMicrophones]);

  const selectedMicrophoneMissing = useMemo(() => {
    if (!settings.microphoneDeviceId) return false;
    return !microphones.some((device) => device.deviceId === settings.microphoneDeviceId);
  }, [microphones, settings.microphoneDeviceId]);

  const languageOptions = useMemo<ReadonlyArray<VoiceInputSelectOption<VoiceInputLanguage>>>(
    () =>
      voiceInputSettings.languageLabel.options.map(({ value, labelKey, descriptionKey }) => ({ value, label: t(labelKey), description: t(descriptionKey) })),
    [t],
  );

  const microphoneOptions = useMemo<ReadonlyArray<VoiceInputSelectOption<string>>>(() => {
    const options: VoiceInputSelectOption<string>[] = [
      {
        value: AUTO_MICROPHONE_VALUE,
        label: t('settings.voiceInput.microphone.options.auto'),
        description: t('settings.voiceInput.microphone.options.autoDetail'),
      },
    ];
    if (selectedMicrophoneMissing && settings.microphoneDeviceId) {
      options.push({
        value: settings.microphoneDeviceId,
        label: t('settings.voiceInput.microphone.options.unavailable'),
        description: t('settings.voiceInput.microphone.options.unavailableDetail'),
      });
    }
    microphones.forEach((device, index) => {
      options.push({
        value: device.deviceId,
        label: deviceLabel(
          device,
          t('settings.voiceInput.microphone.options.unnamed', { index: index + 1 }),
        ),
      });
    });
    return options;
  }, [microphones, selectedMicrophoneMissing, settings.microphoneDeviceId, t]);

  const dictionaryCounts = useMemo(() => {
    const automatic = settings.dictionaryEntries.filter((entry) => entry.source === 'automatic').length;
    const manual = settings.dictionaryEntries.filter((entry) => entry.source === 'manual').length;
    return {
      all: settings.dictionaryEntries.length,
      automatic,
      manual,
      candidates: settings.dictionaryCandidates.length,
    };
  }, [settings.dictionaryCandidates.length, settings.dictionaryEntries]);

  const filteredDictionaryEntries = useMemo(() => {
    if (dictionaryFilter === 'candidates') return [];
    return settings.dictionaryEntries
      .filter((entry) =>
        voiceInputDictionaryEntryMatches(entry, dictionaryFilter, dictionarySearch),
      )
      .sort((a, b) => {
        if (a.source !== b.source) return a.source === 'manual' ? -1 : 1;
        if (a.source === 'automatic') return b.frequency - a.frequency || b.updatedAt - a.updatedAt;
        return b.updatedAt - a.updatedAt;
      });
  }, [dictionaryFilter, dictionarySearch, settings.dictionaryEntries]);

  const filteredDictionaryCandidates = useMemo(() => {
    if (dictionaryFilter !== 'candidates') return [];
    const query = dictionarySearch.trim().toLocaleLowerCase();
    return settings.dictionaryCandidates
      .filter((candidate) => {
        if (!query) return true;
        return candidate.text.toLocaleLowerCase().includes(query)
          || candidate.aliases.some((alias) => alias.text.toLocaleLowerCase().includes(query));
      })
      .sort((a, b) => b.evidenceCount - a.evidenceCount || b.updatedAt - a.updatedAt);
  }, [dictionaryFilter, dictionarySearch, settings.dictionaryCandidates]);

  const filteredHistoryEntries = useMemo(() => {
    const query = historySearch.trim().toLocaleLowerCase();
    if (!query) return historyEntries;
    return historyEntries.filter((entry) =>
      entry.text.toLocaleLowerCase().includes(query)
      || (entry.rawText?.toLocaleLowerCase().includes(query) ?? false),
    );
  }, [historyEntries, historySearch]);

  const visibleHistoryEntries = useMemo(
    () => filteredHistoryEntries.slice(0, historyVisibleCount),
    [filteredHistoryEntries, historyVisibleCount],
  );

  const toggleHistoryDiff = useCallback((entryId: string) => {
    setExpandedHistoryDiffIds((prev) => ({ ...prev, [entryId]: !prev[entryId] }));
  }, []);

  const addDictionaryEntry = useCallback(() => {
    const text = normalizeVoiceInputDictionaryEntryText(newDictionaryEntryText);
    if (!text) return;
    void addDictionarySettingEntry(text).then((ok) => {
      if (!ok) return;
      setNewDictionaryEntryText('');
      setAddingDictionaryEntry(false);
    });
  }, [addDictionarySettingEntry, newDictionaryEntryText]);

  const closeDictionaryEntryDialog = useCallback(() => {
    setAddingDictionaryEntry(false);
    setNewDictionaryEntryText('');
  }, []);

  const importDictionaryCsvFile = useCallback(async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLocaleLowerCase().endsWith('.csv')) {
      toast.error(t('settings.voiceInput.refinement.dictionary.csvImport.errors.fileType'));
      return;
    }
    if (file.size > MAX_VOICE_INPUT_DICTIONARY_CSV_BYTES) {
      toast.error(t('settings.voiceInput.refinement.dictionary.csvImport.errors.fileTooLarge'));
      return;
    }

    let text: string;
    try {
      text = await file.text();
    } catch {
      toast.error(t('settings.voiceInput.refinement.dictionary.csvImport.errors.readFailed'));
      return;
    }

    const parsed = parseVoiceInputDictionaryCsv(text);
    if (!parsed.ok) {
      toast.error(
        t(
          parsed.reason === 'empty'
            ? 'settings.voiceInput.refinement.dictionary.csvImport.errors.empty'
            : 'settings.voiceInput.refinement.dictionary.csvImport.errors.invalidCsv',
          { fileName: file.name },
        ),
      );
      return;
    }

    const merged = mergeVoiceInputDictionaryCsvTerms(settings.dictionaryEntries, parsed.terms);
    if (merged.importedCount === 0) {
      toast.warning(
        t(
          merged.capacitySkippedCount > 0
            ? 'settings.voiceInput.refinement.dictionary.csvImport.errors.capacityFull'
            : 'settings.voiceInput.refinement.dictionary.csvImport.errors.allDuplicate',
        ),
      );
      return;
    }

    const existingKeys = new Set(
      settings.dictionaryEntries.map((entry) => dictionaryTermKey(entry.text)),
    );
    const imported = await importDictionarySettingEntries(
      merged.entries
        .filter((entry) => !existingKeys.has(dictionaryTermKey(entry.text)))
        .map((entry) => entry.text),
    );
    if (!imported) return;
    closeDictionaryEntryDialog();
    const skippedCount =
      parsed.duplicateRowCount +
      parsed.skippedTooLongCount +
      merged.duplicateExistingCount +
      merged.capacitySkippedCount;
    toast.success(
      t(
        skippedCount > 0
          ? 'settings.voiceInput.refinement.dictionary.csvImport.successWithSkipped'
          : 'settings.voiceInput.refinement.dictionary.csvImport.success',
        {
          count: merged.importedCount,
          skipped: skippedCount,
        },
      ),
    );
  }, [
    closeDictionaryEntryDialog,
    importDictionarySettingEntries,
    settings.dictionaryEntries,
    t,
  ]);

  const promoteDictionaryCandidate = useCallback((term: string) => {
    void promoteDictionarySettingCandidate(term).then((ok) => {
      if (ok) toast.success(t('settings.voiceInput.refinement.dictionary.candidates.promotedToast', { term }));
    });
  }, [promoteDictionarySettingCandidate, t]);

  const deleteDictionaryCandidate = useCallback((term: string) => {
    void deleteDictionarySettingCandidate(term);
  }, [deleteDictionarySettingCandidate]);

  const startEditingDictionaryEntry = useCallback((entry: VoiceInputDictionaryEntry) => {
    setEditingDictionaryEntryId(entry.id);
    setEditingDictionaryEntryText(entry.text);
    setEditingDictionaryEntryAliases(formatVoiceInputDictionaryAliasDraft(entry.aliases));
  }, []);

  const cancelEditingDictionaryEntry = useCallback(() => {
    setEditingDictionaryEntryId(null);
    setEditingDictionaryEntryText('');
    setEditingDictionaryEntryAliases('');
  }, []);

  const saveEditingDictionaryEntry = useCallback(() => {
    if (!editingDictionaryEntryId) return;
    const text = normalizeVoiceInputDictionaryEntryText(editingDictionaryEntryText);
    if (!text) {
      void deleteDictionarySettingEntry(editingDictionaryEntryId).then((ok) => {
        if (ok) cancelEditingDictionaryEntry();
      });
      return;
    }
    const aliases = parseVoiceInputDictionaryAliasDraft(editingDictionaryEntryAliases, text);
    void editDictionarySettingEntry(editingDictionaryEntryId, text, aliases).then((ok) => {
      if (ok) cancelEditingDictionaryEntry();
    });
  }, [
    cancelEditingDictionaryEntry,
    deleteDictionarySettingEntry,
    editDictionarySettingEntry,
    editingDictionaryEntryAliases,
    editingDictionaryEntryId,
    editingDictionaryEntryText,
  ]);

  const deleteDictionaryEntry = useCallback(
    (entryId: string) => {
      deleteDictionarySettingEntry(entryId);
      if (editingDictionaryEntryId === entryId) {
        cancelEditingDictionaryEntry();
      }
    },
    [
      cancelEditingDictionaryEntry,
      deleteDictionarySettingEntry,
      editingDictionaryEntryId,
    ],
  );

  const toggleDictionarySearch = useCallback(() => {
    if (dictionarySearchExpanded) {
      setDictionarySearch('');
    }
    setDictionarySearchExpanded(!dictionarySearchExpanded);
  }, [dictionarySearchExpanded]);

  const canResetUsageStats = stats.totalAudioMs > 0 || stats.sessionCount > 0;

  return (
    <SettingsSection variant="page" title={t('settings.voiceInput.title')} description={t('settings.voiceInput.description')}>
      <VoiceConversationGlobalSettingsCard />

      <VoiceInputCard title={t('settings.voiceInput.sections.shared')}>
        <SettingsRow
          id={voiceInputSettings.languageLabel.targetId}
          wrap
          title={t(voiceInputSettings.languageLabel.titleKey)}
          hint={t(voiceInputSettings.languageLabel.descriptionKey)}
          trailing={
            <VoiceInputSelect data-setting-id={voiceInputSettings.languageLabel.id}
              value={settings.language}
              options={languageOptions}
              onChange={setLanguage}
              ariaLabel={t('settings.voiceInput.language.ariaLabel')}
              width="md"
            />
          }
        />

        <SettingsRow
          id={voiceInputSettings.microphoneLabel.targetId}
          wrap
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0">{t(voiceInputSettings.microphoneLabel.titleKey)}</span>
              <VoiceInputPermissionBadge
                label={t('settings.voiceInput.permissions.microphone.label')}
                granted={permissions.microphone.ok}
                onGrant={() => void requestPermission('microphone')}
              />
            </span>
          }
          hint={t(voiceInputSettings.microphoneLabel.descriptionKey)}
          trailing={
            <VoiceInputSelect data-setting-id={voiceInputSettings.microphoneLabel.id}
              value={settings.microphoneDeviceId ?? AUTO_MICROPHONE_VALUE}
              options={microphoneOptions}
              onChange={(value) =>
                setMicrophoneDeviceId(value === AUTO_MICROPHONE_VALUE ? null : value)
              }
              ariaLabel={t('settings.voiceInput.microphone.ariaLabel')}
              width="md"
            />
          }
        />

        <SettingsRow
          title={<span id={voiceInputSettings.interactionSoundLabel.targetId}>{t(voiceInputSettings.interactionSoundLabel.titleKey)}</span>}
          hint={t(voiceInputSettings.interactionSoundLabel.descriptionKey)}
          trailing={
            <Switch data-setting-id={voiceInputSettings.interactionSoundLabel.id}
              checked={settings.playInteractionSound}
              onCheckedChange={setPlayInteractionSound}
              aria-label={t('settings.voiceInput.interactionSound.ariaLabel')}
            />
          }
        />
      </VoiceInputCard>

      <VoiceSpeakerFilterCard
        enabled={settings.speakerFilterEnabled}
        strictness={settings.speakerFilterStrictness}
        strictnessCustomized={settings.speakerFilterStrictnessOverride != null}
        microphoneDeviceId={settings.microphoneDeviceId}
        onEnabledChange={setSpeakerFilterEnabled}
        onStrictnessChange={setSpeakerFilterStrictness}
        onStrictnessReset={resetSpeakerFilterStrictness}
      />

      <VoiceInputCard title={t('settings.voiceInput.sections.dictionary')}>
        <SettingsBlock className="p-0">
          <SettingsField
            title={<span id={voiceInputSettings.refinementDictionaryLabel.targetId}>{t(voiceInputSettings.refinementDictionaryLabel.titleKey)}</span>}
            hint={t(voiceInputSettings.refinementDictionaryLabel.descriptionKey)}
            action={(
              <Button data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                variant="secondary"
                size="md"
                compact
                type="button"
                aria-expanded={customDictionaryExpanded}
                aria-controls="voice-input-custom-dictionary"
                  onClick={() => {
                    if (customDictionaryExpanded) {
                      setDictionarySearchExpanded(false);
                      setDictionarySearch('');
                    }
                    setCustomDictionaryExpanded(!customDictionaryExpanded);
                  }}
                >
                  <span>
                    {t(
                      customDictionaryExpanded
                        ? 'settings.voiceInput.refinement.instructions.collapse'
                        : 'settings.voiceInput.refinement.instructions.edit',
                    )}
                  </span>
                  <ChevronDown
                    size={14}
                    className={cn('transition-transform', customDictionaryExpanded && 'rotate-180')}
                  />
                </Button>
              )}
            >
              {customDictionaryExpanded ? (
                <div id="voice-input-custom-dictionary" className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-4 rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-3 py-2.5">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <p className="text-13 font-medium text-[var(--settings-section-title)]">
                        {t('settings.voiceInput.refinement.dictionary.autoLearning.label')}
                      </p>
                      <p className="text-12 leading-[1.35] text-[var(--text-secondary)]">
                        {t('settings.voiceInput.refinement.dictionary.autoLearning.hint')}
                        {!externalDictionaryLearningSupported ? (
                          <span className="mt-1 block">
                            {t('settings.voiceInput.refinement.dictionary.autoLearning.externalAppMacOnly')}
                          </span>
                        ) : null}
                      </p>
                    </div>

                    <Switch data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                      checked={settings.autoDictionaryEnabled}
                      onCheckedChange={setAutoDictionaryEnabled}
                      aria-label={t('settings.voiceInput.refinement.dictionary.autoLearning.ariaLabel')}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4 rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-3 py-2.5">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <p className="text-13 font-medium text-[var(--settings-section-title)]">
                        {t('settings.voiceInput.refinement.dictionary.deviceSync.label')}
                      </p>
                      <p className="text-12 leading-[1.35] text-[var(--text-secondary)]">
                        {t('settings.voiceInput.refinement.dictionary.deviceSync.hint')}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <DefaultOverrideControls
                        isCustomized={settings.dictionarySyncEnabledOverride != null}
                        onReset={() => {
                          void resetDictionarySyncEnabled().then((ok) => {
                            if (ok) toast.success(t('settings.defaults.restored'));
                          });
                        }}
                      />
                      <Switch data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                        checked={settings.dictionarySyncEnabled}
                        onCheckedChange={setDictionarySyncEnabled}
                        aria-label={t('settings.voiceInput.refinement.dictionary.deviceSync.ariaLabel')}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <SegmentedControl data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                      aria-label={t('settings.voiceInput.refinement.dictionary.ariaLabel')}
                      value={dictionaryFilter}
                      onValueChange={setDictionaryFilter}
                      options={DICTIONARY_FILTERS.map((filter) => ({
                        value: filter,
                        label: (
                          <>
                            {t(`settings.voiceInput.refinement.dictionary.filters.${filter}`)}
                            <span className="text-11 opacity-60">{dictionaryCounts[filter]}</span>
                          </>
                        ),
                      }))}
                    />

                    <div className="flex items-center gap-2">
                      <Tip
                        text={t(
                          dictionarySearchExpanded
                            ? 'settings.voiceInput.refinement.dictionary.closeSearch'
                            : 'settings.voiceInput.refinement.dictionary.searchAriaLabel',
                        )}
                        side="top"
                      >
                        <button data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                          type="button"
                          aria-pressed={dictionarySearchExpanded}
                          aria-label={t(
                            dictionarySearchExpanded
                              ? 'settings.voiceInput.refinement.dictionary.closeSearch'
                              : 'settings.voiceInput.refinement.dictionary.searchAriaLabel',
                          )}
                          onClick={toggleDictionarySearch}
                          className={cn(
                            'flex h-8 w-8 items-center justify-center rounded-full transition-colors',
                            'border border-[var(--settings-btn-secondary-border)]',
                            dictionarySearchExpanded
                              ? 'bg-[var(--settings-section-title)] text-[var(--settings-theme-card-bg)]'
                              : 'bg-[var(--settings-btn-secondary-bg)] text-[var(--settings-btn-secondary-text)] hover:bg-[var(--settings-btn-secondary-hover-bg)]',
                          )}
                        >
                          <Search size={14} />
                        </button>
                      </Tip>

                      <Button data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                        variant="cta"
                        size="md"
                        compact
                        type="button"
                        onClick={() => {
                          setAddingDictionaryEntry(true);
                          setNewDictionaryEntryText('');
                        }}
                      >
                        <Plus size={14} />
                        {t('settings.voiceInput.refinement.dictionary.add')}
                      </Button>
                    </div>
                  </div>

                  {dictionarySearchExpanded ? (
                    <SearchInput
                      data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                      inputRef={dictionarySearchInputRef}
                      value={dictionarySearch}
                      onChange={setDictionarySearch}
                      aria-label={t('settings.voiceInput.refinement.dictionary.searchAriaLabel')}
                      placeholder={t('settings.voiceInput.refinement.dictionary.searchPlaceholder')}
                    />
                  ) : null}

                  <Dialog.Root
                    open={addingDictionaryEntry}
                    onOpenChange={(open) => {
                      if (!open) {
                        closeDictionaryEntryDialog();
                        return;
                      }
                      setAddingDictionaryEntry(true);
                    }}
                  >
                    <Dialog.Portal>
                      <Dialog.Overlay
                        className={cn(
                          'modal-scrim fixed inset-0 z-modal',
                        )}
                        style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
                      />
                      <Dialog.Content
                        onPointerDownOutside={(event) => event.preventDefault()}
                        className={cn(
                          'modal-panel fixed left-1/2 top-1/2 z-modal-raised w-[min(520px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2',
                          'p-5 outline-none',
                        )}
                        style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
                      >
                        <Dialog.Title className="text-18 font-medium leading-[1.35] text-[var(--settings-section-title)]">
                          {t('settings.voiceInput.refinement.dictionary.addDialog.title')}
                        </Dialog.Title>
                        <Dialog.Description className="sr-only">
                          {t('settings.voiceInput.refinement.dictionary.addDialog.description')}
                        </Dialog.Description>
                        <input data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                          ref={newDictionaryEntryInputRef}
                          value={newDictionaryEntryText}
                          onChange={(event) => setNewDictionaryEntryText(event.currentTarget.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              addDictionaryEntry();
                            }
                            if (event.key === 'Escape') {
                              closeDictionaryEntryDialog();
                            }
                          }}
                          aria-label={t('settings.voiceInput.refinement.dictionary.newAriaLabel')}
                          placeholder={t('settings.voiceInput.refinement.dictionary.newPlaceholder')}
                          className={cn(
                            'mt-5 h-12 w-full rounded-xl px-4',
                            'border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
                            'text-15 text-[var(--settings-input-text)] outline-none transition-colors',
                            'placeholder:text-[var(--settings-input-placeholder)]',
                            'hover:border-[var(--settings-input-border-focus)]',
                            'focus-visible:border-[var(--settings-input-border-focus)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                          )}
                        />
                        <input data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                          ref={dictionaryCsvInputRef}
                          type="file"
                          accept=".csv,text/csv"
                          className="sr-only"
                          tabIndex={-1}
                          onChange={(event) => {
                            const file = event.currentTarget.files?.[0] ?? null;
                            event.currentTarget.value = '';
                            void importDictionaryCsvFile(file);
                          }}
                        />
                        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                          <Tip text={t('settings.voiceInput.refinement.dictionary.csvImport.tooltip')} side="top">
                            <Button data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                              variant="secondary"
                              size="lg"
                              tone="quiet"
                              type="button"
                              onClick={() => dictionaryCsvInputRef.current?.click()}
                            >
                              <Upload size={15} />
                              {t('settings.voiceInput.refinement.dictionary.csvImport.label')}
                            </Button>
                          </Tip>
                          <div className="flex items-center gap-2">
                            <Dialog.Close asChild>
                              <Button data-setting-id={voiceInputSettings.refinementDictionaryLabel.id} variant="secondary" size="lg" type="button">
                                {t('settings.voiceInput.refinement.dictionary.cancel')}
                              </Button>
                            </Dialog.Close>
                            <Button data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                              variant="cta"
                              size="lg"
                              type="button"
                              onClick={addDictionaryEntry}
                              disabled={normalizeVoiceInputDictionaryEntryText(newDictionaryEntryText).length === 0}
                            >
                              {t('settings.voiceInput.refinement.dictionary.addDialog.submit')}
                            </Button>
                          </div>
                        </div>
                      </Dialog.Content>
                    </Dialog.Portal>
                  </Dialog.Root>

                  {dictionaryFilter === 'candidates' ? (
                    filteredDictionaryCandidates.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">
                          {t('settings.voiceInput.refinement.dictionary.candidates.hint')}
                        </p>
                        <div className="grid gap-2 md:grid-cols-2">
                          {filteredDictionaryCandidates.map((candidate) => (
                            <div
                              key={candidate.text}
                              className={cn(
                                'group flex min-w-0 items-start gap-2 rounded-xl border border-[var(--settings-input-border)]',
                                'bg-[var(--settings-input-bg)] px-3 py-2.5 transition-colors',
                                'hover:bg-[var(--settings-menu-bg-hover)]',
                              )}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <p className="truncate text-13 font-medium text-[var(--settings-section-title)]">
                                    {candidate.text}
                                  </p>
                                  <span className="shrink-0 rounded-full border border-[var(--settings-input-border)] px-1.5 py-0.5 text-11 leading-none text-[var(--text-secondary)]">
                                    {t('settings.voiceInput.refinement.dictionary.candidates.evidenceCount', {
                                      count: candidate.evidenceCount,
                                    })}
                                  </span>
                                </div>
                                {candidate.aliases.length > 0 ? (
                                  <p className="mt-0.5 line-clamp-2 text-11 leading-[1.35] text-[var(--text-secondary)]">
                                    {t('settings.voiceInput.refinement.dictionary.aliases', {
                                      aliases: candidate.aliases
                                        .map((alias) => alias.text)
                                        .join(t('settings.voiceInput.refinement.dictionary.aliasSeparator')),
                                    })}
                                  </p>
                                ) : null}
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <Tip text={t('settings.voiceInput.refinement.dictionary.candidates.promoteTooltip')} side="top">
                                  <Button data-settings-search-action="Promote dictionary candidate to formal entry"
                                    variant="secondary"
                                    size="sm"
                                    compact
                                    type="button"
                                    onClick={() => promoteDictionaryCandidate(candidate.text)}
                                  >
                                    <ArrowUpRight size={13} />
                                    {t('settings.voiceInput.refinement.dictionary.candidates.promote')}
                                  </Button>
                                </Tip>
                                <Tip text={t('settings.voiceInput.refinement.dictionary.delete')} side="top">
                                  <button data-settings-search-action="Delete this dictionary candidate"
                                    type="button"
                                    onClick={() => deleteDictionaryCandidate(candidate.text)}
                                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--settings-section-sublabel)] transition-colors hover:bg-[var(--settings-btn-secondary-hover-bg)] hover:text-[var(--settings-section-title)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
                                    aria-label={t('settings.voiceInput.refinement.dictionary.delete')}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </Tip>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <p className="rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-4 py-3 text-12 leading-[1.4] text-[var(--text-secondary)]">
                        {t('settings.voiceInput.refinement.dictionary.candidates.empty')}
                      </p>
                    )
                  ) : filteredDictionaryEntries.length > 0 ? (
                    <div className="grid gap-2 md:grid-cols-2">
                      {filteredDictionaryEntries.map((entry) => {
                        const editing = editingDictionaryEntryId === entry.id;
                        return (
                          <div
                            key={entry.id}
                            className={cn(
                              'group min-w-0 rounded-xl border border-[var(--settings-input-border)]',
                              'bg-[var(--settings-input-bg)] px-3 py-2.5 transition-colors',
                              'hover:bg-[var(--settings-menu-bg-hover)]',
                              editing && 'md:col-span-2',
                            )}
                          >
                            {editing ? (
                              <div className="flex min-w-0 flex-col gap-2.5">
                                <label className="flex min-w-0 flex-col gap-1">
                                  <span className="text-11 font-medium text-[var(--settings-section-sublabel)]">
                                    {t('settings.voiceInput.refinement.dictionary.termLabel')}
                                  </span>
                                  <input data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                                    ref={editingDictionaryEntryInputRef}
                                    value={editingDictionaryEntryText}
                                    onChange={(event) =>
                                      setEditingDictionaryEntryText(event.currentTarget.value)
                                    }
                                    onKeyDown={(event) => {
                                      if (
                                        event.key === 'Enter' &&
                                        !event.nativeEvent.isComposing
                                      ) {
                                        event.preventDefault();
                                        saveEditingDictionaryEntry();
                                      }
                                      if (event.key === 'Escape') cancelEditingDictionaryEntry();
                                    }}
                                    aria-label={t(
                                      'settings.voiceInput.refinement.dictionary.editAriaLabel',
                                    )}
                                    className={cn(
                                      'h-9 min-w-0 rounded-full px-3 text-13',
                                      'border border-[var(--settings-input-border)] bg-[var(--settings-theme-card-bg)]',
                                      'text-[var(--settings-input-text)] outline-none transition-colors',
                                      'focus-visible:border-[var(--settings-input-border-focus)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                                    )}
                                  />
                                </label>

                                <label className="flex min-w-0 flex-col gap-1">
                                  <span className="text-11 font-medium text-[var(--settings-section-sublabel)]">
                                    {t(
                                      'settings.voiceInput.refinement.dictionary.aliasesEditLabel',
                                    )}
                                  </span>
                                  <textarea data-setting-id={voiceInputSettings.refinementDictionaryLabel.id}
                                    value={editingDictionaryEntryAliases}
                                    onChange={(event) =>
                                      setEditingDictionaryEntryAliases(event.currentTarget.value)
                                    }
                                    onKeyDown={(event) => {
                                      if (
                                        (event.metaKey || event.ctrlKey) &&
                                        event.key === 'Enter' &&
                                        !event.nativeEvent.isComposing
                                      ) {
                                        event.preventDefault();
                                        saveEditingDictionaryEntry();
                                      }
                                      if (event.key === 'Escape') cancelEditingDictionaryEntry();
                                    }}
                                    aria-label={t(
                                      'settings.voiceInput.refinement.dictionary.aliasesEditAriaLabel',
                                    )}
                                    placeholder={t(
                                      'settings.voiceInput.refinement.dictionary.aliasesPlaceholder',
                                    )}
                                    rows={3}
                                    className={cn(
                                      'min-h-[76px] w-full resize-y rounded-lg px-3 py-2 text-12 leading-[1.45]',
                                      'border border-[var(--settings-input-border)] bg-[var(--settings-theme-card-bg)]',
                                      'text-[var(--settings-input-text)] outline-none transition-colors',
                                      'placeholder:text-[var(--text-placeholder)]',
                                      'focus-visible:border-[var(--settings-input-border-focus)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                                    )}
                                  />
                                  <span className="text-11 leading-[1.35] text-[var(--text-secondary)]">
                                    {t('settings.voiceInput.refinement.dictionary.aliasesEditHint')}
                                  </span>
                                </label>

                                <div className="flex items-center justify-end gap-1.5">
                                  <Tip
                                    text={t('settings.voiceInput.refinement.dictionary.cancel')}
                                    side="top"
                                  >
                                    <button data-settings-search-action="Cancel editing this dictionary entry"
                                      type="button"
                                      onClick={cancelEditingDictionaryEntry}
                                      className={cn(
                                        'flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors',
                                        'border border-[var(--settings-btn-secondary-border)]',
                                        'bg-[var(--settings-btn-secondary-bg)] text-[var(--settings-btn-secondary-text)]',
                                        'hover:bg-[var(--settings-btn-secondary-hover-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                                      )}
                                      aria-label={t(
                                        'settings.voiceInput.refinement.dictionary.cancel',
                                      )}
                                    >
                                      <X size={14} />
                                    </button>
                                  </Tip>
                                  <Tip
                                    text={t('settings.voiceInput.refinement.dictionary.save')}
                                    side="top"
                                  >
                                    <button data-settings-search-action="Save this dictionary entry"
                                      type="button"
                                      onClick={saveEditingDictionaryEntry}
                                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--settings-section-title)] text-[var(--settings-theme-card-bg)] transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
                                      aria-label={t(
                                        'settings.voiceInput.refinement.dictionary.save',
                                      )}
                                    >
                                      <Check size={14} />
                                    </button>
                                  </Tip>
                                </div>
                              </div>
                            ) : (
                              <div className="flex min-w-0 items-start gap-2">
                                <span
                                  role="img"
                                  className={cn(
                                    'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full',
                                    entry.source === 'automatic'
                                      ? 'text-[var(--text-secondary-mid)]'
                                      : 'text-[var(--text-tertiary)]',
                                  )}
                                  aria-label={t(
                                    `settings.voiceInput.refinement.dictionary.sources.${entry.source}`,
                                  )}
                                  title={t(
                                    `settings.voiceInput.refinement.dictionary.sources.${entry.source}`,
                                  )}
                                >
                                  {dictionarySourceIcon(entry.source)}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <p className="truncate text-13 font-medium text-[var(--settings-section-title)]">
                                    {entry.text}
                                  </p>
                                  {entry.aliases.length > 0 ? (
                                    <p className="mt-0.5 line-clamp-2 text-11 leading-[1.35] text-[var(--text-secondary)]">
                                      {t('settings.voiceInput.refinement.dictionary.aliases', {
                                        aliases: entry.aliases
                                          .map((alias) => alias.text)
                                          .join(
                                            t(
                                              'settings.voiceInput.refinement.dictionary.aliasSeparator',
                                            ),
                                          ),
                                      })}
                                    </p>
                                  ) : null}
                                </div>
                                <div
                                  className={cn(
                                    'flex shrink-0 items-center gap-1 opacity-0 transition-opacity',
                                    'group-hover:opacity-100 group-focus-within:opacity-100',
                                  )}
                                >
                                  <Tip
                                    text={t('settings.voiceInput.refinement.dictionary.edit')}
                                    side="top"
                                  >
                                    <button data-settings-search-action="Edit this dictionary entry"
                                      type="button"
                                      onClick={() => startEditingDictionaryEntry(entry)}
                                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--settings-section-sublabel)] transition-colors hover:bg-[var(--settings-btn-secondary-hover-bg)] hover:text-[var(--settings-section-title)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
                                      aria-label={t(
                                        'settings.voiceInput.refinement.dictionary.edit',
                                      )}
                                    >
                                      <Pencil size={13} />
                                    </button>
                                  </Tip>
                                  <Tip
                                    text={t('settings.voiceInput.refinement.dictionary.delete')}
                                    side="top"
                                  >
                                    <button data-settings-search-action="Delete this dictionary entry"
                                      type="button"
                                      onClick={() => deleteDictionaryEntry(entry.id)}
                                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--settings-section-sublabel)] transition-colors hover:bg-[var(--settings-btn-secondary-hover-bg)] hover:text-[var(--settings-section-title)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
                                      aria-label={t(
                                        'settings.voiceInput.refinement.dictionary.delete',
                                      )}
                                    >
                                      <Trash2 size={13} />
                                    </button>
                                  </Tip>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-4 py-3 text-12 leading-[1.4] text-[var(--text-secondary)]">
                      {t(
                        dictionaryFilter === 'automatic'
                          ? 'settings.voiceInput.refinement.dictionary.emptyAutomatic'
                          : dictionaryFilter === 'manual'
                            ? 'settings.voiceInput.refinement.dictionary.emptyManual'
                            : 'settings.voiceInput.refinement.dictionary.emptyAll',
                      )}
                    </p>
                  )}
                </div>
              ) : null}
            </SettingsField>
          </SettingsBlock>
      </VoiceInputCard>

      <VoiceInputServiceSourceCard modelSelection={modelSelection} />

      <VoiceOfflineAsrCard
        enabled={settings.offlineAsrEnabled}
        alwaysLocal={settings.offlineAsrAlwaysLocal}
        onEnabledChange={setOfflineAsrEnabled}
        onAlwaysLocalChange={setOfflineAsrAlwaysLocal}
      />

      <VoiceWakeWordCard
        enabled={settings.wakeWordEnabled === true}
        continuousMode={settings.wakeWordContinuousMode === true}
        sensitivity={settings.wakeWordSensitivity}
        onEnabledChange={setWakeWordEnabled}
        onContinuousModeChange={setWakeWordContinuousMode}
        onSensitivityChange={setWakeWordSensitivity}
      />

      <VoiceInputCard title={t('settings.voiceInput.sections.dictation')}>
        <SettingsRow
          id={voiceInputSettings.shortcutLabel.targetId}
          wrap
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0">{t(voiceInputSettings.shortcutLabel.titleKey)}</span>
              {shouldShowInputMonitoringBadge({
                supportsGlobalShortcut: supportsGlobalShortcutSetting,
                shortcutNeedsPermission: shortcutNeedsKeyboardListenerPermission,
                fnRecordingBlocked,
                permissionStatus: permissions.inputMonitoring.status,
              })
                ? (
                  <VoiceInputPermissionBadge
                    label={t('settings.voiceInput.permissions.inputMonitoring.label')}
                    granted={permissions.inputMonitoring.ok}
                    onGrant={() => void requestPermission('inputMonitoring')}
                    tooltip={t('settings.voiceInput.permissions.inputMonitoring.tooltip')}
                  />
                )
                : null}
            </span>
          }
          hint={
            supportsGlobalShortcutSetting
              ? (
                <>
                  {t(voiceInputSettings.shortcutLabel.descriptionKey)}
                  {fnRecordingBlocked ? (
                    <span className="mt-1 block">
                      {t('settings.voiceInput.shortcut.fnNeedsInputMonitoring')}
                    </span>
                  ) : shortcutAwaitingInputMonitoring ? (
                    <span className="mt-1 block">
                      {t('settings.voiceInput.shortcut.awaitingInputMonitoring')}
                    </span>
                  ) : null}
                </>
              )
              : waylandPortalAvailable
                ? (
                  <>
                    {t(
                      waylandGlobalShortcuts.isHyprland
                        ? 'settings.voiceInput.shortcut.waylandPortalHyprlandAvailable'
                        : 'settings.voiceInput.shortcut.waylandPortalAvailable',
                    )}
                    {showWaylandHyprlandBindHint ? (
                      <span className="mt-1 block">
                        {t('settings.voiceInput.shortcut.waylandPortalHyprlandHint', {
                          shortcutId: waylandVoicePortalShortcutId,
                          legacyBind: `bind = CTRL ALT, SPACE, global, ${waylandVoicePortalShortcutId}`,
                          luaBind: `hl.bind("CTRL + ALT + SPACE", hl.dsp.global("${waylandVoicePortalShortcutId}"))`,
                        })}
                      </span>
                    ) : null}
                  </>
                )
                : isLinuxWaylandShortcut
                  ? t(
                    waylandGlobalShortcuts.unavailableReason === 'app-id-required'
                      ? 'settings.voiceInput.shortcut.waylandPortalAppIdRequired'
                      : waylandGlobalShortcuts.unavailableReason === 'helper-dependency-missing'
                        ? 'settings.voiceInput.shortcut.waylandPortalHelperDependencyMissing'
                        : 'settings.voiceInput.shortcut.waylandPortalUnavailable',
                  )
                  : t('settings.voiceInput.shortcut.linuxUnsupported')
          }
          trailing={(
            <div className="flex flex-col items-end gap-2">
              <div className="flex w-[320px] max-w-full flex-wrap items-center justify-end gap-2">
                <button data-setting-id={voiceInputSettings.shortcutLabel.id}
                  ref={shortcutButtonRef}
                  type="button"
                  onClick={() => setRecordingShortcut(true)}
                  onKeyDown={handleShortcutKeyDown}
                  onKeyUp={handleShortcutKeyUp}
                  className={cn(
                    'flex h-9 min-w-[180px] flex-1 items-center justify-between gap-2.5 rounded-full px-3.5',
                    'border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
                    'text-left text-[var(--settings-input-text)] outline-none transition-colors',
                    recordingShortcut
                      ? 'border-[var(--settings-section-title)]'
                      : 'hover:border-[var(--settings-input-border-focus)] focus-visible:border-[var(--settings-input-border-focus)]',
                  )}
                  aria-label={t('settings.voiceInput.shortcut.ariaLabel')}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Keyboard size={15} className="shrink-0 text-[var(--settings-section-sublabel)]" />
                    <span className="truncate text-13 font-medium leading-[1.25]">
                      {shortcutLabel}
                    </span>
                  </span>
                </button>

                <Button data-setting-id={voiceInputSettings.shortcutLabel.id}
                  variant="secondary"
                  size="md"
                  compact
                  type="button"
                  disabled={!settings.shortcut}
                  onClick={() => commitRecordedShortcut(null)}
                  className="shrink-0"
                >
                  {t('settings.voiceInput.shortcut.clear')}
                </Button>
              </div>
              {waylandPortalAvailable && (
                <div role="group" aria-label={t('settings.shortcuts.waylandPortalConfigure')} className="flex w-[320px] max-w-full flex-wrap items-center justify-end gap-2">
                  <span
                    className={cn(
                      'inline-flex min-w-[72px] items-center justify-center rounded-[4px] border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] px-2 py-1 text-12 font-medium',
                      waylandVoiceBound
                        ? 'text-[var(--text-secondary)]'
                        : 'text-[var(--text-tertiary)]',
                    )}
                  >
                    {waylandVoiceTrigger ||
                      (waylandVoiceBound
                        ? t('settings.voiceInput.shortcut.waylandPortalBound')
                        : t('settings.voiceInput.shortcut.none'))}
                  </span>
                  <Button data-setting-id={voiceInputSettings.shortcutLabel.id}
                    variant="secondary"
                    size="md"
                    compact
                    type="button"
                    onClick={() => void handleConfigureWaylandShortcuts()}
                    className="shrink-0"
                  >
                    {t('settings.shortcuts.waylandPortalConfigure')}
                  </Button>
                </div>
              )}
            </div>
          )}
        />

        <SettingsRow
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span id={voiceInputSettings.refinementEnabledLabel.targetId} className="min-w-0">
                {t(voiceInputSettings.refinementEnabledLabel.titleKey)}
              </span>
              {permissions.accessibility.status === 'not-required'
                ? null
                : (
                  <VoiceInputPermissionBadge
                    label={t('settings.voiceInput.permissions.accessibility.label')}
                    granted={permissions.accessibility.ok}
                    onGrant={() => void requestPermission('accessibility')}
                    tooltip={[
                      t('settings.voiceInput.permissions.accessibility.tooltip'),
                      !permissions.accessibility.ok && usesMacProtectionOverride(window.electronAPI.platform, window.electronAPI.osRelease)
                        ? t('macControlPermission.selectApp', { app: window.electronAPI.macPermissionAppName ?? 'Cindy' })
                        : '',
                    ].filter(Boolean).join(' ')}
                  />
                )}
            </span>
          }
          hint={t(voiceInputSettings.refinementEnabledLabel.descriptionKey)}
          trailing={
            <Switch data-setting-id={voiceInputSettings.refinementEnabledLabel.id}
              checked={settings.refinementEnabled}
              onCheckedChange={setRefinementEnabled}
              aria-label={t('settings.voiceInput.refinement.enabled.ariaLabel')}
            />
          }
        />

        {settings.refinementEnabled ? (
          <SettingsBlock id={voiceInputSettings.refinementInstructionsLabel.targetId} className="p-0">
            <VoiceInputCollapsibleTextarea
              id="voice-input-refinement-instructions"
              label={t(voiceInputSettings.refinementInstructionsLabel.titleKey)}
              hint={t(voiceInputSettings.refinementInstructionsLabel.descriptionKey)}
              expanded={refinementRulesExpanded}
              onExpandedChange={setRefinementRulesExpanded}
              value={settings.refinementInstructions}
              onChange={setRefinementInstructions}
              maxLength={MAX_VOICE_INPUT_REFINEMENT_INSTRUCTIONS_CHARS}
              rows={5}
              ariaLabel={t('settings.voiceInput.refinement.instructions.ariaLabel')}
              placeholder={t('settings.voiceInput.refinement.instructions.placeholder')}
              editLabel={t('settings.voiceInput.refinement.instructions.edit')}
              collapseLabel={t('settings.voiceInput.refinement.instructions.collapse')}
            />
          </SettingsBlock>
        ) : null}

        {supportsSystemAudioMuteSetting ? (
          <SettingsRow
            title={<span id={voiceInputSettings.muteSystemAudioLabel.targetId}>{t(voiceInputSettings.muteSystemAudioLabel.titleKey)}</span>}
            hint={t(voiceInputSettings.muteSystemAudioLabel.descriptionKey)}
            trailing={
              <Switch data-setting-id={voiceInputSettings.muteSystemAudioLabel.id}
                checked={settings.muteSystemAudio}
                onCheckedChange={setMuteSystemAudio}
                aria-label={t('settings.voiceInput.muteSystemAudio.ariaLabel')}
              />
            }
          />
        ) : (
          <SettingsBlock>
            <p className={SETTINGS_HINT}>
              {t('settings.voiceInput.muteSystemAudio.linuxUnsupported')}
            </p>
          </SettingsBlock>
        )}

        <SettingsRow
          title={<span id={voiceInputSettings.fastActivationLabel.targetId}>{t(voiceInputSettings.fastActivationLabel.titleKey)}</span>}
          hint={t(voiceInputSettings.fastActivationLabel.descriptionKey)}
          trailing={
            <Switch data-setting-id={voiceInputSettings.fastActivationLabel.id}
              checked={settings.fastActivationEnabled}
              onCheckedChange={setFastActivationEnabled}
              aria-label={t('settings.voiceInput.fastActivation.ariaLabel')}
            />
          }
        />
      </VoiceInputCard>

      <VoiceInputCard
        id={voiceInputSettings.sectionsUsageData.targetId}
        title={t(voiceInputSettings.sectionsUsageData.titleKey)}
        action={
          <Button data-settings-search-action="Reset voice-input usage statistics"
            variant="secondary"
            tone="danger"
            size="md"
            compact
            type="button"
            disabled={!canResetUsageStats}
            onClick={resetUsageStats}
            className="shrink-0"
          >
            {t('settings.voiceInput.usage.reset')}
          </Button>
        }
      >
        <SettingsBlock>
          <dl className="grid gap-3 sm:grid-cols-3">
            <div className="min-w-0">
              <dt className="text-12 leading-[1.3] text-[var(--text-secondary)]">
                {t('settings.voiceInput.usage.duration')}
              </dt>
              <dd className="mt-1 truncate text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
                {formatAudioDuration(stats.totalAudioMs)}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-12 leading-[1.3] text-[var(--text-secondary)]">
                {t('settings.voiceInput.usage.estimatedCost')}
              </dt>
              <dd className="mt-1 truncate text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
                {formatUsd(cost.totalUsd)}
              </dd>
              <dd className="mt-1 truncate text-11 leading-[1.3] text-[var(--text-secondary)]">
                {t('settings.voiceInput.usage.costBreakdown', {
                  asr: formatUsd(cost.asrUsd),
                  refine: formatUsd(cost.refineUsd),
                })}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-12 leading-[1.3] text-[var(--text-secondary)]">
                {t('settings.voiceInput.usage.sessions')}
              </dt>
              <dd className="mt-1 truncate text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
                {stats.sessionCount}
              </dd>
              <dd className="mt-1 text-11 leading-[1.3] text-[var(--text-secondary)]">
                {t('settings.voiceInput.usage.outcomes', {
                  noSpeech: stats.noSpeechSessionCount,
                  failed: stats.failedSessionCount,
                })}
              </dd>
            </div>
          </dl>
        </SettingsBlock>

        <SettingsBlock>
          <button data-setting-id={voiceInputSettings.historyLabel.id}
            type="button"
            onClick={() => setHistoryExpanded((prev) => !prev)}
            aria-expanded={historyExpanded}
            aria-controls="voice-input-history-panel"
            title={t(
              historyExpanded
                ? 'settings.voiceInput.historyToggle.hide'
                : 'settings.voiceInput.historyToggle.show',
            )}
            className={cn(
              'flex w-full items-center justify-between gap-3 rounded-lg py-1 text-left',
              'transition-colors hover:opacity-90',
            )}
          >
            <span id={voiceInputSettings.historyLabel.targetId} className={SETTINGS_ROW_LABEL_CLASS}>
              {t(voiceInputSettings.historyLabel.titleKey)}
              <span className="ml-2 text-12 font-normal text-[var(--text-secondary)]">
                ({historyEntries.length})
              </span>
            </span>
            <ChevronDown
              size={16}
              className={cn(
                'shrink-0 text-[var(--settings-section-sublabel)] transition-transform',
                historyExpanded && 'rotate-180',
              )}
              aria-hidden="true"
            />
          </button>

          {historyExpanded ? (
            <div id="voice-input-history-panel" className="mt-3 flex flex-col gap-3">
              {historyEntries.length > 0 ? (
                <>
                  <SearchInput
                    data-setting-id={voiceInputSettings.historyLabel.id}
                    value={historySearch}
                    onChange={(next) => {
                      setHistorySearch(next);
                      setHistoryVisibleCount(HISTORY_PAGE_SIZE);
                    }}
                    aria-label={t('settings.voiceInput.history.searchAriaLabel')}
                    placeholder={t('settings.voiceInput.history.searchPlaceholder')}
                  />
                  {visibleHistoryEntries.length > 0 ? (
                    <div className="flex flex-col gap-2">
                      {visibleHistoryEntries.map((entry) => {
                        const hasRawDiff = Boolean(entry.rawText && entry.rawText !== entry.text);
                        const diffExpanded = Boolean(expandedHistoryDiffIds[entry.id]);
                        return (
                          <div
                            key={entry.id}
                            className={cn(
                              'flex flex-col gap-2 rounded-xl p-3',
                              'border border-[var(--settings-theme-card-border)]',
                              'bg-[var(--settings-input-bg)]',
                            )}
                          >
                            <div className="flex items-start gap-3">
                              <div className="min-w-0 flex-1">
                                <p className="max-h-[92px] overflow-y-auto whitespace-pre-wrap break-words text-13 leading-[1.45] text-[var(--settings-section-title)]">
                                  {entry.text}
                                </p>
                                <div className="mt-1 flex flex-wrap items-center gap-2">
                                  <p className="text-11 leading-[1.3] text-[var(--text-tertiary)]">
                                    {formatHistoryTime(entry.createdAt, i18n.resolvedLanguage ?? i18n.language)}
                                  </p>
                                  {hasRawDiff ? (
                                    <button data-settings-search-action="Toggle raw ASR vs refined comparison"
                                      type="button"
                                      onClick={() => toggleHistoryDiff(entry.id)}
                                      className="inline-flex items-center gap-1 rounded-full border border-[var(--settings-input-border)] px-2 py-0.5 text-11 leading-none text-[var(--settings-section-sublabel)] transition-colors hover:bg-[var(--settings-btn-secondary-hover-bg)] hover:text-[var(--settings-section-title)]"
                                    >
                                      <Sparkles size={11} aria-hidden />
                                      {t(
                                        diffExpanded
                                          ? 'settings.voiceInput.history.hideRawComparison'
                                          : 'settings.voiceInput.history.showRawComparison',
                                      )}
                                    </button>
                                  ) : null}
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-1">
                                <Tip text={t('settings.voiceInput.history.copy')} side="top">
                                  <button data-settings-search-action="Copy this voice-input history entry"
                                    type="button"
                                    onClick={() => {
                                      void handleCopyHistoryEntry(entry.text);
                                    }}
                                    className={cn(
                                      'inline-flex h-8 w-8 items-center justify-center rounded-full',
                                      'border border-[var(--settings-btn-secondary-border)]',
                                      'bg-[var(--settings-btn-secondary-bg)] text-[var(--settings-btn-secondary-text)]',
                                      'transition-colors hover:bg-[var(--settings-btn-secondary-hover-bg)]',
                                    )}
                                    aria-label={t('settings.voiceInput.history.copyAria')}
                                  >
                                    <Copy size={13} />
                                  </button>
                                </Tip>
                                <Tip text={t('settings.voiceInput.history.delete')} side="top">
                                  <button data-settings-search-action="Delete this voice-input history entry"
                                    type="button"
                                    onClick={() => deleteHistoryEntry(entry.id)}
                                    className={cn(
                                      'inline-flex h-8 w-8 items-center justify-center rounded-full',
                                      'border border-[var(--settings-btn-secondary-border)]',
                                      'bg-[var(--settings-btn-secondary-bg)] text-[var(--settings-btn-secondary-text)]',
                                      'transition-colors hover:bg-[var(--settings-btn-secondary-hover-bg)]',
                                    )}
                                    aria-label={t('settings.voiceInput.history.deleteAria')}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </Tip>
                              </div>
                            </div>

                            {hasRawDiff && diffExpanded ? (
                              <div className="grid gap-2 rounded-lg border border-[var(--settings-input-border)] bg-[var(--settings-theme-card-bg)] p-2.5 sm:grid-cols-2">
                                <div className="min-w-0">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-11 font-medium text-[var(--text-secondary)]">
                                      {t('settings.voiceInput.history.rawLabel')}
                                    </span>
                                    <button data-settings-search-action="Copy raw ASR transcript"
                                      type="button"
                                      onClick={() => void handleCopyHistoryEntry(entry.rawText!)}
                                      className="text-11 text-[var(--text-tertiary)] transition-colors hover:text-[var(--settings-section-title)]"
                                    >
                                      {t('settings.voiceInput.history.copy')}
                                    </button>
                                  </div>
                                  <p className="mt-1 whitespace-pre-wrap break-words text-12 leading-[1.45] text-[var(--text-secondary)]">
                                    {entry.rawText}
                                  </p>
                                </div>
                                <div className="min-w-0 border-t border-[var(--settings-input-border)] pt-2 sm:border-l sm:border-t-0 sm:pl-2.5 sm:pt-0">
                                  <span className="text-11 font-medium text-[var(--settings-section-title)]">
                                    {t('settings.voiceInput.history.refinedLabel')}
                                  </span>
                                  <p className="mt-1 whitespace-pre-wrap break-words text-12 leading-[1.45] text-[var(--settings-section-title)]">
                                    {entry.text}
                                  </p>
                                </div>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                      {filteredHistoryEntries.length > visibleHistoryEntries.length ? (
                        <div className="flex justify-center pt-1">
                          <Button data-settings-search-action="Load more voice-input history entries"
                            variant="secondary"
                            size="sm"
                            compact
                            type="button"
                            onClick={() =>
                              setHistoryVisibleCount((count) => count + HISTORY_PAGE_INCREMENT)
                            }
                          >
                            {t('settings.voiceInput.history.loadMore', {
                              count: filteredHistoryEntries.length - visibleHistoryEntries.length,
                            })}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <p className="rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-input-bg)] px-4 py-3 text-12 leading-[1.4] text-[var(--text-secondary)]">
                      {t('settings.voiceInput.history.noSearchResults')}
                    </p>
                  )}
                </>
              ) : (
                <p className="rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-input-bg)] px-4 py-3 text-12 leading-[1.4] text-[var(--text-secondary)]">
                  {t('settings.voiceInput.history.empty')}
                </p>
              )}
            </div>
          ) : null}
        </SettingsBlock>
      </VoiceInputCard>
    </SettingsSection>
  );
}
