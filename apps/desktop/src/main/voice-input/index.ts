import { onceWebContentsEvent, subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import {
  registerVoiceConversationIpc,
  type VoiceConversationDictationCoordinator,
} from '../voice-conversation/index.js';
import { hasVoiceConversationLease } from '../voice-conversation/lease.js';
import {
  VOICE_CONVERSATION_ACTIVE_MESSAGE,
  VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE,
} from '../../shared/voiceInputErrors.js';
import { app, ipcMain, shell, systemPreferences, type WebContents } from 'electron';
import fs from 'node:fs/promises';

import {
  DictationDictionaryAdvisor,
  DictationRefiner,
  HybridAsrProvider,
  VoiceInputController,
  VoiceTimelineLogger,
  buildAsrRecognitionHints,
  hasAsrRecognitionHints,
  sanitizeActiveAppContext,
  takeRefinementContextHead,
  takeRefinementContextTail,
  truncateRefinementReply,
  getDictationDictionaryAdviceSkipReason,
  type AsrRecognitionHints,
  type DictationDictionaryAdviceInput,
  type DictationDictionaryAdviceResult,
  type EditableRange,
  type HybridAsrStatus,
  type SpeechSegment,
  type AsrEvent,
  type AsrProvider,
  type AudioTrace,
  type DictationRefinementContext,
  type TextModelClient,
  type VoiceInputRendererEvent,
  type VoiceTimelineEvent,
} from '@cindy/voice-input-core';
import { createLogger } from '../logger.js';
import { getVoiceInputRateLimitMessage } from './voiceInputStartError.js';
import {
  isProviderModelRouteDisabled,
  isUtilityRouteDisabled,
  isUtilityRoutePaymentRequired,
  requestUtilityText,
} from '../utility-model/oneShotCandidates.js';
import { getMaker } from '../maker-host/index.js';
import { getEffectiveAuxiliaryModelChainSnapshot } from '../utility-model/resolveAuxiliaryModelChain.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { getProviderSecretStore, readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import {
  OpenAiCompatibleTranscriptionProvider,
} from './OpenAiCompatibleTranscriptionProvider.js';
import {
  listReusableCustomAsrProviders,
  resolveCustomAsrHttpConnection,
  type CustomAsrReusableProviderSummary,
} from './customAsrProviderReuse.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedTopLevelCindyRendererEvent,
} from '../security/trustedAppRenderer.js';
import { publishMicrophonePermissionSnapshot, registerMicrophonePermissionIpc } from './microphonePermissionIpc.js';
import {
  desktopCodexAuthAdapter,
  readOwnerScopedXdGatewayKey,
} from '../maker-host/auth-adapters.js';
import { reportCindyGatewayKeyRejected } from '../model-access/gatewayKeyRejection.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  getPersistedAppSessionMode,
  isAppSessionBoundaryPending,
} from '../appSessionState.js';
import { claudeUpstreamEndpoint } from '../maker-host/runtime-configs.js';
import {
  requireBoolean,
  requireBoundedString,
  requireObject,
  throwIpcError,
} from '../utils/ipcValidate.js';
import {
  CodexResponsesTextModelClient,
  prewarmCodexResponsesEndpoint,
} from './CodexResponsesTextModelClient.js';
import { ElevenLabsScribeProvider } from './ElevenLabsScribeProvider.js';
import { DictionaryLearningTextModelClient } from './DictionaryLearningTextModelClient.js';
import { FallbackAsrProvider } from './FallbackAsrProvider.js';
import {
  FallbackTextModelClient,
  type FallbackTextModelAttempt,
} from './FallbackTextModelClient.js';
import {
  LiteLlmTranscriptionProvider,
  transcribeLiteLlmAudioFile,
} from './LiteLlmTranscriptionProvider.js';
import {
  LiteLlmTextModelClient,
  makeRefinerPromptCacheKey,
  prewarmLiteLlmRefinerEndpoint,
} from './LiteLlmTextModelClient.js';
import {
  invalidatePrewarmedRealtimeAsrWebSocketSession,
  RealtimeAsrWebSocketProvider,
  prewarmRealtimeAsrWebSocketSession,
  type RealtimeAsrWebSocketProviderOptions,
} from './RealtimeAsrWebSocketProvider.js';
import { VolcengineSaucAsrProvider } from './VolcengineSaucAsrProvider.js';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  CindyVoiceRunContext,
  getVoiceApiWebSocketOriginHint,
  isCindyVoiceServiceReady,
  type CindyVoiceAsrConnection,
} from './CindyVoiceSessionClient.js';
import { orderVoiceInputProvidersByHealth } from './VoiceInputProviderHealth.js';
import {
  collectRefinerPrewarmTransports,
  orderVoiceInputRefinerChainForRuntime,
} from './VoiceInputRefinerRouting.js';
import { isActiveCatalogVoiceRefinerProfile } from './mapAuxiliaryRefsToVoiceRefiners.js';
import {
  getMicrophoneSettingsUrl,
  isExplicitMicrophonePermissionDenied,
  resolveMicrophonePermissionSnapshot,
  type VoiceInputMicrophonePermissionCache,
} from './permissions.js';
import { hasWindowsMuteDiagnostic } from '../../../../remote-daemon/src/platform/windowsMute.js';
import { systemAudioMuteGuard } from './SystemAudioMuteGuard.js';
import { VoiceInputOperationQueue } from './VoiceInputOperationQueue.js';
import {
  awaitGlobalOverlayPasteSnapshot,
  getGlobalOverlayPasteTarget,
  getVoiceInputAccessibilityPermissionSnapshot,
  getVoiceInputInputMonitoringPermissionCachedSnapshot,
  isGlobalVoiceInputOverlaySender,
  refreshVoiceInputInputMonitoringPermissionSnapshot,
  registerActiveInlineVoiceInputWebContents,
  showVoiceInputDictionaryToast,
  takeOverlayDictionaryToastAnchor,
  unregisterActiveInlineVoiceInputWebContents,
} from './global.js';
import {
  registerVoiceInputDataStoreIpc,
  voiceInputDataStore,
} from './VoiceInputDataStore.js';
import {
  toDictionaryLearningCandidateState,
  toDictionaryLearningEntryState,
} from '../../shared/voiceInputData.js';
import {
  buildLiteLlmRealtimeWebSocketUrl,
  DEFAULT_VOICE_INPUT_PROVIDER_KIND,
  getVoiceInputAsrProfile,
  getVoiceInputAsrProfiles,
  isRealtimeAsrProvider,
  liteLlmRealtimeHeaders,
  resolveVoiceInputProviderKindAlias,
  type VoiceInputAsrProfile,
  type VoiceInputProviderKind,
} from './voiceInputAsrConfig.js';
import {
  getVoiceInputModelSelection,
  getVoiceInputModelSelectionConfigPath,
  effectiveVoiceInputServiceMode,
  reloadVoiceInputModelSelection,
  setVoiceInputModelSelection,
  validateVoiceInputCustomAsrConfig,
  voiceInputAsrChainForServiceMode,
  voiceInputModelSelectionSignature,
  type VoiceInputCustomAsrConfig,
  type VoiceInputModelSelection,
  type VoiceInputModelSelectionPatch,
  type VoiceInputServiceMode,
} from './VoiceInputModelSelection.js';
import {
  DEFAULT_VOICE_INPUT_REFINER_PROVIDER_KIND,
  getVoiceInputRefinerProfile,
  getVoiceInputRefinerProfiles,
  resolveVoiceInputRefinerProviderKindAlias,
  type VoiceInputRefinerProfile,
  type VoiceInputRefinerProviderKind,
} from '../../shared/voiceInputRefinerProfiles.js';
import {
  canReuseVoiceInputCustomAsrCredential,
  isCustomHttpBatchAsrProtocol,
  MAX_CUSTOM_ASR_API_KEY_CHARS,
  resolveVoiceInputCustomAsrWebsocketUrl,
} from '../../shared/voiceInputCustomAsr.js';
import {
  persistVoiceInputSelectionWithCustomAsrSecret,
  type CustomAsrSecretUpdate,
} from './voiceInputCustomAsrPersistence.js';
import {
  VOICE_INPUT_TEST_CONNECTION_CHANNEL,
  type VoiceInputConnectionTestResult,
} from '../../shared/voiceInputConnectionTest.js';
import { runSerializedVoiceInputConnectionTest } from './voiceInputConnectionTest.js';
import { getSpeakerFilterService, registerVoiceSpeakerFilterIpc } from './speaker/index.js';
import { getLocalAsrService, registerVoiceLocalAsrIpc } from './local-asr/index.js';
import { getWakeWordService, registerWakeWordIpc } from './wake-word/index.js';
import { LocalSherpaAsrProvider } from './local-asr/LocalSherpaAsrProvider.js';
import { createDesktopHybridLocalAsrProvider } from './desktopHybridAsr.js';
import {
  recordDesktopObservedSpokenText,
  resolveDesktopOnDeviceSpeechLocale,
} from './desktopSpokenLocaleStore.js';
import {
  shutdownMacOnDeviceSpeechHelper,
  warmMacOnDeviceSpeechAssets,
  warmMacOnDeviceSpeechHelper,
} from './MacOnDeviceAsrProvider.js';

const log = createLogger('voice-input');
let customAsrCredentialRevision = 0;

const CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE =
  '语音服务暂时不可用，请稍后重试。';

function isManagedVoiceAsrProfile(profile: VoiceInputAsrProfile): boolean {
  return profile.id.startsWith('litellm-') && profile.mode !== 'batch-http';
}

function isVoiceInputByokMode(): boolean {
  const selection = readActiveVoiceInputModelSelection('service-mode');
  return effectiveVoiceInputServiceMode(
    selection.serviceMode,
    getAppCapabilities().canUseCindyAccountServices,
  ) === 'byok';
}

type StartResult =
  | { ok: true; runId: string }
  | { ok: false; error: string; authErrorReason?: string };

type VoiceInputActionResult =
  | { ok: true }
  | { ok: false; error: string };

export type VoiceInputAudioFileTranscriptionInput = {
  bytes: Buffer | Uint8Array;
  mimeType?: string;
  fileName?: string;
  sourceLanguage?: string;
};

export type VoiceInputAudioFileTranscriptionResult = {
  text: string;
  provider: VoiceInputProviderKind;
  model: string;
};

type ActiveVoiceInput = {
  admission: { cancelled: boolean };
  recordingId?: string;
  controller: VoiceInputController;
  provider: AsrProvider;
  sourceLanguage?: string;
  refinementEnabled?: boolean;
};

type VoiceInputReadiness = {
  ok: boolean;
  serviceMode: VoiceInputServiceMode;
  provider: VoiceInputProviderKind;
  providerModel: string;
  auth: 'api-key' | 'codex' | 'local';
  settingsTab: 'api-keys' | 'connections' | 'providers';
  error?: string;
  authErrorReason?: string;
  failureReason?:
    | 'custom-asr-config-missing'
    | 'custom-asr-key-missing'
    | 'custom-asr-provider-unavailable'
    | 'codex-realtime-unsupported'
    | 'local-asr-model-unavailable';
};

type VoiceInputRefinerReadiness = {
  ok: boolean;
  provider: VoiceInputRefinerProviderKind;
  model: string;
  auth: 'api-key' | 'codex';
  settingsTab: 'api-keys' | 'connections' | 'providers';
  error?: string;
  authErrorReason?: string;
};

type VoiceInputRefinerChainRuntimeResolution = {
  refinerChainProfiles: VoiceInputRefinerProfile[];
  refinerReadinessList: VoiceInputRefinerReadiness[];
  readyRefinerProfiles: VoiceInputRefinerProfile[];
};

type VoiceInputModelSelectionIpcResult = {
  selection: VoiceInputModelSelection;
  defaultAsrProvider: VoiceInputProviderKind;
  asrProfiles: Array<{
    id: VoiceInputProviderKind;
    model: string;
    displayName: string;
    source: VoiceInputAsrProfile['source'];
    mode: VoiceInputAsrProfile['mode'];
    auth: VoiceInputAsrProfile['auth'];
    pricing?: VoiceInputAsrProfile['pricing'];
  }>;
  refinerProfiles: Array<{
    id: VoiceInputRefinerProviderKind;
    model: string;
    transport: VoiceInputRefinerProfile['transport'];
    auth: VoiceInputRefinerProfile['auth'];
  }>;
  readiness: VoiceInputReadiness;
  customAsrApiKeyConfigured: boolean;
  customAsrReusableProviders?: CustomAsrReusableProviderSummary[];
};

type VoiceInputSystemPermissions = {
  microphone: VoiceInputMicrophonePermissionCache;
  inputMonitoring: VoiceInputMicrophonePermissionCache;
  accessibility: VoiceInputMicrophonePermissionCache;
};

type StartPayload = {
  recordingId?: string;
  sourceLanguage?: string;
  refinementEnabled?: boolean;
  refinementContext?: DictationRefinementContext;
  refinementCacheScope?: string;
};

type AudioPayload = {
  pcm16k: ArrayBuffer;
  trace?: AudioTrace;
};

type BenchmarkFixtureAudioResult =
  | { ok: true; path: string; wav: ArrayBuffer }
  | { ok: false };

export type DictionaryAdviceIpcResult =
  | { ok: true; actions: DictationDictionaryAdviceResult['actions']; elapsedMs: number; ignoreReason?: string | null }
  | { ok: false; error: string };

const activeByWebContentsId = new Map<number, ActiveVoiceInput>();
let voiceConversationDictation: VoiceConversationDictationCoordinator | null = null;
let pendingDictationStarts = 0;

function hasActiveDictationActivity(): boolean {
  return (
    activeByWebContentsId.size > 0 ||
    pendingDictationStarts > 0 ||
    systemAudioMuteGuard.hasPendingOrActiveMute
  );
}

function canSuspendVoiceConversationForDictation(): boolean {
  if (!hasVoiceConversationLease()) return true;
  return voiceConversationDictation?.canSuspendForDictation() === true;
}

async function ensureVoiceConversationSuspendedForDictation(): Promise<boolean> {
  if (!hasVoiceConversationLease()) return true;
  if (!voiceConversationDictation?.canSuspendForDictation()) return false;
  return voiceConversationDictation.suspendForDictation();
}

const dictationCaptures = new Map<WebContents, { ids: Set<string>; clear: () => void }>();

function syncWakeWordDictationPause(): void {
  const paused = dictationCaptures.size > 0 || hasActiveDictationActivity();
  getWakeWordService().setPaused('dictation', paused);
}

function setDictationCapture(sender: WebContents, captureId: string, active: boolean): void {
  const captures = dictationCaptures.get(sender);
  if (!active) {
    if (captures?.ids.delete(captureId) && captures.ids.size === 0) captures.clear();
    return;
  }
  if (captures) {
    captures.ids.add(captureId);
    return;
  }
  const clear = () => {
    unsubscribe();
    dictationCaptures.delete(sender);
    syncWakeWordDictationPause();
  };
  const unsubscribe = subscribeWebContentsEvents(
    sender,
    ['did-navigate', clear],
    ['render-process-gone', clear],
    ['destroyed', clear, 'once'],
  );
  dictationCaptures.set(sender, { ids: new Set([captureId]), clear });
  syncWakeWordDictationPause();
}

function maybeResumeVoiceConversationAfterDictation(): void {
  syncWakeWordDictationPause();
  if (hasActiveDictationActivity()) return;
  void voiceConversationDictation?.resumeFromDictation().catch(() => undefined);
}

function classifyRefinementRejectionReason(reason: unknown): string {
  if (typeof reason !== 'string') return 'unknown';
  const trimmed = reason.trim();
  if (
    trimmed === 'no_change' ||
    trimmed === 'empty_input' ||
    trimmed === 'empty_output' ||
    trimmed === 'diverged_too_far' ||
    trimmed === 'stale_run' ||
    trimmed === 'cancelled' ||
    trimmed === 'run_failed' ||
    trimmed === 'unknown'
  ) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'refinement stopped producing text' || lower === 'refinement deadline exceeded'
    || lower.includes('timeout') || lower.includes('timed out') || lower.includes('abort')) {
    return 'timeout';
  }
  if (lower.includes('cancel')) return 'cancelled';
  if (lower.includes('rate limit') || lower.includes('429')) return 'rate_limited';
  return 'error';
}
const recordingAudioOwners = new Map<number, Map<string, { owner: symbol; muteGeneration: number }>>();
function audioOwner(webContentsId: number, recordingId?: string, acquiring = false): number | symbol {
  if (recordingId === undefined) return webContentsId;
  if (typeof recordingId !== 'string' || recordingId.length === 0 || recordingId.length > 128) {
    throw new Error('Invalid voice recording ID');
  }
  let owners = recordingAudioOwners.get(webContentsId);
  if (!owners) { owners = new Map(); recordingAudioOwners.set(webContentsId, owners); }
  let owner = owners.get(recordingId);
  if (!owner) { owner = { owner: Symbol('dictation-audio'), muteGeneration: 0 }; owners.set(recordingId, owner); }
  if (acquiring) owner.muteGeneration++;
  return owner.owner;
}
const voiceInputOperations = new VoiceInputOperationQueue();
const destroyedWebContentsListeners = new Set<number>();
let appRestoreRegistered = false;
let cachedMicrophonePermission: VoiceInputMicrophonePermissionCache | null = null;
let rendererVerifiedMicrophonePermission = false;
let cachedVoiceInputReadiness: VoiceInputReadiness | null = null;
let cachedVoiceInputReadinessOwner: ReturnType<typeof activeOwnerScopeKey> | undefined;
let readinessRefreshPromise: Promise<VoiceInputReadiness> | null = null;
const voiceInputReadinessListeners = new Set<(ready: boolean) => void>();
let lastModelSelectionSignature = '';
let readinessGeneration = 0;
const MAX_REFINEMENT_SIDE_CONTEXT_CHARS = 1_200;
const MAX_REFINEMENT_REPLY_TO_MESSAGE_CHARS = 500;
const MAX_USER_REFINEMENT_INSTRUCTIONS_CHARS = 1_000;
const MAX_USER_DICTIONARY_CHARS = 4_000;
const MAX_DICTIONARY_ALIAS_HINT_CHARS = 120;
const MAX_DICTIONARY_ALIAS_HINTS = 1_000;
const MAX_DICTIONARY_ALIAS_HINT_ALIASES = 8;
const VOICE_INPUT_REFINEMENT_CACHE_SCOPE = 'voice-input-refinement';
const VOICE_INPUT_REFINER_IDLE_TIMEOUT_MS = 4_000;
const VOICE_INPUT_MANAGED_REFINER_IDLE_TIMEOUT_MS = 12_000;
const DICTIONARY_LEARNING_TEXT_DEBUG = !app.isPackaged;

export async function adviseAndRecordVoiceInputDictionaryLearning(
  payload: DictationDictionaryAdviceInput | undefined,
  options: {
    senderId?: number | string;
    sourceLabel?: string;
    fromOverlaySender?: boolean;
  } = {},
): Promise<DictionaryAdviceIpcResult> {
  if (!payload?.beforeText || !payload.afterText) {
    return { ok: true, actions: [], elapsedMs: 0 };
  }

  const ownerScopeKey = activeOwnerScopeKey();
  const auxiliaryChainSnapshot = getEffectiveAuxiliaryModelChainSnapshot();
  const sourceLabel = options.sourceLabel ?? payload.source ?? 'in_app';
  const toastAnchor = options.fromOverlaySender === true
    ? takeOverlayDictionaryToastAnchor()
    : null;
  const skipReason = getDictationDictionaryAdviceSkipReason(payload);
  if (skipReason) {
    log.debug('dictionary learning advice skipped', {
      source: sourceLabel,
      reason: skipReason,
      rawTranscriptChars: payload.rawTranscriptText?.length ?? 0,
      beforeChars: payload.beforeText.length,
      afterChars: payload.afterText.length,
      debugText: DICTIONARY_LEARNING_TEXT_DEBUG
        ? {
            rawTranscriptText: payload.rawTranscriptText,
            beforeText: payload.beforeText,
            afterText: payload.afterText,
          }
        : undefined,
    });
    return {
      ok: true,
      actions: [],
      elapsedMs: 0,
      ignoreReason: DICTIONARY_LEARNING_TEXT_DEBUG ? skipReason : null,
    };
  }

  try {
    const advisorClient = new DictionaryLearningTextModelClient(
      (prompt, requestOptions) => requestUtilityText(getMaker(), prompt, requestOptions),
      () => assertVoiceInputOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot),
    );
    const advisor = new DictationDictionaryAdvisor({
      client: advisorClient,
      model: 'auxiliary',
      debug: DICTIONARY_LEARNING_TEXT_DEBUG,
    });
    const settings = voiceInputDataStore.getSettings();
    const adviceInput: DictationDictionaryAdviceInput = {
      ...payload,
      existingEntries: toDictionaryLearningEntryState(settings.dictionaryEntries),
      existingCandidates: toDictionaryLearningCandidateState(settings.dictionaryCandidates),
    };
    const result = await advisor.advise(adviceInput);
    assertVoiceInputOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot);
    const recordResult = voiceInputDataStore.recordDictionaryLearningActions(result.actions);
    if (recordResult.newAutomaticEntries.length > 0) {
      showVoiceInputDictionaryToast(
        recordResult.newAutomaticEntries.map((entry) => ({
          entryId: entry.id,
          term: entry.text,
        })),
        { anchor: toastAnchor },
      );
    }
    log.debug('dictionary learning advice', {
      source: sourceLabel,
      rawTranscriptChars: payload.rawTranscriptText?.length ?? 0,
      beforeChars: payload.beforeText.length,
      afterChars: payload.afterText.length,
      actions: result.actions.map((action) => ({
        action: action.action,
        term: action.term,
        aliases: action.aliases,
        type: action.type,
        confidence: action.confidence,
        reason: action.reason,
      })),
      auxiliaryProvider: advisorClient.servedRoute?.providerId,
      auxiliaryModel: advisorClient.servedRoute?.model,
      ignoreReason: result.ignoreReason,
      elapsedMs: Math.round(result.elapsedMs),
      debugText: DICTIONARY_LEARNING_TEXT_DEBUG
        ? {
            rawTranscriptText: payload.rawTranscriptText,
            beforeText: payload.beforeText,
            afterText: payload.afterText,
          }
        : undefined,
    });
    return {
      ok: true,
      actions: result.actions,
      elapsedMs: Math.round(result.elapsedMs),
      ignoreReason: result.ignoreReason,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('dictionary learning advice failed', {
      source: sourceLabel,
      rawTranscriptChars: payload.rawTranscriptText?.length ?? 0,
      beforeChars: payload.beforeText.length,
      afterChars: payload.afterText.length,
      error: message,
    });
    return { ok: false, error: message };
  }
}

function resolveBenchmarkFixtureAudioPath(): string | null {
  if (app.isPackaged) return null;
  const value = process.env.XDT_VOICE_INPUT_BENCHMARK_AUDIO?.trim();
  return value ? value : null;
}

async function readBenchmarkFixtureAudio(): Promise<BenchmarkFixtureAudioResult> {
  const audioPath = resolveBenchmarkFixtureAudioPath();
  if (!audioPath) return { ok: false };
  const buffer = await fs.readFile(audioPath);
  return {
    ok: true,
    path: audioPath,
    wav: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  };
}

function summarizeTimelineEventForLog(event: VoiceTimelineEvent): Record<string, unknown> {
  const summary: Record<string, unknown> = { ...event };
  for (const key of ['text', 'basedOnText', 'refinedText'] as const) {
    const value = summary[key];
    if (typeof value === 'string') {
      summary[`${key}Chars`] = value.length;
      delete summary[key];
    }
  }
  delete summary.message;
  if (event.type === 'refine_rejected') summary.reason = classifyRefinementRejectionReason(event.reason);
  if (event.type === 'asr_recovery_failed' || event.type === 'asr_session_rotation_failed') {
    summary.reason = event.reason === 'empty_transcript' ? 'empty_transcript' : 'error';
  }
  return summary;
}

function summarizeVoiceLatency(
  events: ReadonlyMap<string, VoiceTimelineEvent>,
  submitted: Extract<VoiceTimelineEvent, { type: 'submitted' }>,
  provider: string | null,
  hybridStatus?: HybridAsrStatus,
): Record<string, unknown> {
  const start = events.get(`${submitted.runId}:start_clicked`);
  const stop = events.get(`${submitted.runId}:stop_clicked`);
  const elapsed = (type: VoiceTimelineEvent['type']): number | undefined => {
    const event = events.get(`${submitted.runId}:${type}`);
    if (!event || !start) return undefined;
    if ('elapsedMs' in event && typeof event.elapsedMs === 'number') return Math.round(event.elapsedMs);
    return Math.max(0, event.at - start.at);
  };
  return {
    runId: submitted.runId,
    provider: provider ?? undefined,
    totalMs: elapsed('submitted'),
    firstAudioChunkMs: elapsed('first_audio_chunk'),
    asrConnectedMs: elapsed('asr_connected'),
    firstPartialMs: elapsed('first_partial'),
    stableReceivedMs: elapsed('stable_received'),
    submittedMs: elapsed('submitted'),
    stopToSubmittedMs: stop ? Math.max(0, submitted.at - stop.at) : undefined,
    deferredPreviewCount: hybridStatus?.deferredPreviewCount,
    fallbackReason: hybridStatus?.fallbackReason,
    submitSource: submitted.source,
  };
}

function registerVoiceInputWebContentsDestroyedCleanup(sender: WebContents): void {
  const webContentsId = sender.id;
  if (destroyedWebContentsListeners.has(webContentsId)) return;
  destroyedWebContentsListeners.add(webContentsId);
  onceWebContentsEvent(sender, 'destroyed', () => {
    destroyedWebContentsListeners.delete(webContentsId);
    const active = activeByWebContentsId.get(webContentsId);
    unregisterActiveInlineVoiceInputWebContents(webContentsId);
    activeByWebContentsId.delete(webContentsId);
    void (async () => {
      try {
        if (active) {
          active.admission.cancelled = true;
          await active.controller.cancel();
        }
      } finally {
        if (active) {
          await disposeVoiceInputProvider(active.provider, 'web_contents_destroyed', {
            sourceLanguage: active.sourceLanguage,
            refinementEnabled: active.refinementEnabled,
          });
        }
        for (const id of [...(recordingAudioOwners.get(webContentsId)?.keys() ?? [])]) {
          await restoreSystemAudioForSender(webContentsId, id);
        }
        await restoreSystemAudioForSender(webContentsId);
        maybeResumeVoiceConversationAfterDictation();
      }
    })().catch(() => log.warn('voice input cleanup failed after window closed', { webContentsId }));
  });
}

function resolveAsrLanguageHint(explicit?: string): string | undefined {
  const override = explicit?.trim();
  if (!override || override.toLowerCase() === 'auto') return undefined;
  return override;
}

function resolveRefineSourceLanguage(explicit?: string): string {
  const override = explicit?.trim();
  if (override && override.toLowerCase() !== 'auto') return override;

  const preferred = app.getPreferredSystemLanguages().find((language) => language.trim().length > 0)?.trim();
  if (preferred) return preferred;

  return app.getLocale() || app.getSystemLocale() || 'auto';
}

function normalizeRefinementContext(
  context: DictationRefinementContext | undefined,
  sourceLanguage: string,
): DictationRefinementContext {
  const contextSourceLanguage = context?.sourceLanguage?.trim();
  const effectiveSourceLanguage =
    contextSourceLanguage && contextSourceLanguage.toLowerCase() !== 'auto'
      ? contextSourceLanguage
      : sourceLanguage;

  const activeApp = sanitizeActiveAppContext(context?.activeApp);
  return {
    uiLanguage: truncateText(context?.uiLanguage ?? app.getLocale(), 32),
    sourceLanguage: truncateText(effectiveSourceLanguage, 32),
    userRefinementInstructions: truncateText(
      context?.userRefinementInstructions ?? '',
      MAX_USER_REFINEMENT_INSTRUCTIONS_CHARS,
    ),
    userDictionary: truncateMultilineText(context?.userDictionary ?? '', MAX_USER_DICTIONARY_CHARS),
    dictionaryAliasHints: normalizeDictionaryAliasHints(context?.dictionaryAliasHints),
    voiceInputHistory: normalizeMultilineText(context?.voiceInputHistory ?? ''),
    selectionBefore: takeTail(context?.selectionBefore ?? '', MAX_REFINEMENT_SIDE_CONTEXT_CHARS),
    selectedText: takeHead(context?.selectedText ?? '', MAX_REFINEMENT_SIDE_CONTEXT_CHARS),
    selectionAfter: takeHead(context?.selectionAfter ?? '', MAX_REFINEMENT_SIDE_CONTEXT_CHARS),
    ...(activeApp ? { activeApp } : {}),
    replyToMessage: truncateRefinementReply(
      context?.replyToMessage ?? '',
      MAX_REFINEMENT_REPLY_TO_MESSAGE_CHARS,
    ),
  };
}

function omitActiveAppFromRefinementContext(
  context: DictationRefinementContext,
): DictationRefinementContext {
  if (!context.activeApp) return context;
  const { activeApp, ...rest } = context;
  void activeApp;
  return rest;
}

function beginOverlayContextInjection(
  rendererContext: DictationRefinementContext | undefined,
  sender: Electron.WebContents,
  targetContext: DictationRefinementContext,
): Promise<void> | null {
  if (!isGlobalVoiceInputOverlaySender(sender)) return null;

  if (!targetContext.activeApp) {
    const syncActiveApp = sanitizeActiveAppContext(getGlobalOverlayPasteTarget());
    if (syncActiveApp) {
      targetContext.activeApp = syncActiveApp;
    }
  }

  const hasAnySelection = Boolean(
    rendererContext?.selectionBefore ||
    rendererContext?.selectedText ||
    rendererContext?.selectionAfter,
  );
  if (hasAnySelection && targetContext.activeApp) return null;

  return awaitGlobalOverlayPasteSnapshot({ timeoutMs: 800 })
    .then(({ context: overlayContext, target: overlayTarget }) => {
      if (!targetContext.activeApp && overlayTarget) {
        const sanitizedApp = sanitizeActiveAppContext(overlayTarget);
        if (sanitizedApp) {
          targetContext.activeApp = sanitizedApp;
        }
      }
      if (hasAnySelection || !overlayContext) return;
      targetContext.selectionBefore = takeTail(overlayContext.selectionBefore, MAX_REFINEMENT_SIDE_CONTEXT_CHARS);
      targetContext.selectedText = takeHead(overlayContext.selectedText, MAX_REFINEMENT_SIDE_CONTEXT_CHARS);
      targetContext.selectionAfter = takeHead(overlayContext.selectionAfter, MAX_REFINEMENT_SIDE_CONTEXT_CHARS);
    })
    .catch((error: unknown) => {
      log.debug('overlay AX context injection failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

function summarizeRefinementContext(context: DictationRefinementContext): {
  userRefinementInstructionsChars: number;
  userDictionaryChars: number;
  dictionaryAliasHints: number;
  voiceInputHistoryChars: number;
  beforeChars: number;
  selectedChars: number;
  afterChars: number;
  hasActiveApp: boolean;
  replyToMessageChars: number;
  sourceLanguage?: string;
} {
  return {
    userRefinementInstructionsChars: context.userRefinementInstructions?.length ?? 0,
    userDictionaryChars: context.userDictionary?.length ?? 0,
    dictionaryAliasHints: context.dictionaryAliasHints?.length ?? 0,
    voiceInputHistoryChars: context.voiceInputHistory?.length ?? 0,
    beforeChars: context.selectionBefore?.length ?? 0,
    selectedChars: context.selectedText?.length ?? 0,
    afterChars: context.selectionAfter?.length ?? 0,
    hasActiveApp: Boolean(context.activeApp),
    replyToMessageChars: context.replyToMessage?.length ?? 0,
    sourceLanguage: context.sourceLanguage,
  };
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, maxChars).trim();
}

function normalizeDictionaryAliasHints(
  hints: DictationRefinementContext['dictionaryAliasHints'],
): NonNullable<DictationRefinementContext['dictionaryAliasHints']> | undefined {
  if (!Array.isArray(hints)) return undefined;
  const normalized = hints
    .flatMap((hint) => {
      const term = truncateText(typeof hint?.term === 'string' ? hint.term : '', MAX_DICTIONARY_ALIAS_HINT_CHARS);
      if (!term) return [];
      const aliases = Array.isArray(hint.aliases)
        ? hint.aliases.flatMap((alias) => {
          const text = truncateText(
            typeof alias?.text === 'string' ? alias.text : '',
            MAX_DICTIONARY_ALIAS_HINT_CHARS,
          );
          if (!text) return [];
          return [{
            text,
            count: normalizePositiveInteger(alias.count),
          }];
        })
        : [];
      if (aliases.length === 0) return [];
      return [{
        term,
        frequency: normalizePositiveInteger(hint.frequency),
        aliases: aliases.slice(0, MAX_DICTIONARY_ALIAS_HINT_ALIASES),
      }];
    })
    .slice(0, MAX_DICTIONARY_ALIAS_HINTS);
  return normalized.length > 0 ? normalized : undefined;
}

function normalizePositiveInteger(value: unknown): number {
  return Math.max(1, Math.floor(typeof value === 'number' && Number.isFinite(value) ? value : 1));
}

function truncateMultilineText(text: string, maxChars: number): string {
  const normalized = normalizeMultilineText(text);
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, maxChars).trim();
}

function normalizeMultilineText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function takeHead(text: string, maxChars: number): string {
  return takeRefinementContextHead(text, maxChars);
}

function takeTail(text: string, maxChars: number): string {
  return takeRefinementContextTail(text, maxChars);
}

function readActiveVoiceInputModelSelection(reason: string): ReturnType<typeof getVoiceInputModelSelection> {
  const selection = getVoiceInputModelSelection();
  const signature = voiceInputModelSelectionSignature(selection);
  if (!lastModelSelectionSignature) {
    lastModelSelectionSignature = signature;
  } else if (signature !== lastModelSelectionSignature) {
    lastModelSelectionSignature = signature;
    resetVoiceInputModelSelectionCaches(reason, selection);
  }
  return selection;
}

function resolveVoiceInputProviderKind(): VoiceInputProviderKind {
  return readActiveVoiceInputModelSelection('resolve-asr-provider').asrProvider;
}

function resolveVoiceInputProviderModel(provider: VoiceInputProviderKind): string {
  return provider === 'custom-realtime-asr'
    ? (readActiveVoiceInputModelSelection('resolve-custom-asr-model').customAsr?.model
      ?? getVoiceInputAsrProfile(provider).model)
    : getVoiceInputAsrProfile(provider).model;
}

function isActiveCustomHttpBatchAsr(selection?: VoiceInputModelSelection): boolean {
  const active = selection ?? readActiveVoiceInputModelSelection('check-custom-http-batch');
  return active.asrProvider === 'custom-realtime-asr'
    && isCustomHttpBatchAsrProtocol(active.customAsr?.protocol);
}

function readCustomAsrReusableProviders(): CustomAsrReusableProviderSummary[] {
  try {
    return listReusableCustomAsrProviders(getActiveCatalog(), readCustomProviderKey);
  } catch (error) {
    log.warn('failed to list reusable custom ASR providers', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

function resolveActiveCustomHttpBatchConnection(customAsr: VoiceInputCustomAsrConfig | undefined) {
  return resolveCustomAsrHttpConnection(
    customAsr,
    getActiveCatalog(),
    readCustomProviderKey,
    () => getProviderSecretStore().get('voice-asr'),
    claudeUpstreamEndpoint(),
  );
}

function voiceInputConnectionTestConfigurationKey(
  selection: VoiceInputModelSelection,
  customHttpConnection: ReturnType<typeof resolveActiveCustomHttpBatchConnection> | null,
): string {
  return JSON.stringify({
    ownerIdentity: getActiveAppSession().dataOwnerId ?? 'local',
    serviceMode: selection.serviceMode,
    asrProvider: selection.asrProvider,
    asrProviderChain: selection.asrProviderChain,
    customAsr: selection.customAsr ?? null,
    customHttpRoute: customHttpConnection?.ok
      ? [customHttpConnection.endpointUrl, customHttpConnection.allowUnauthenticated]
      : customHttpConnection?.error ?? null,
    customAsrCredentialRevision,
  });
}

function resolveVoiceInputAsrChain(): VoiceInputProviderKind[] {
  const selection = readActiveVoiceInputModelSelection('resolve-asr-chain');
  const chain = voiceInputAsrChainForServiceMode({
    ...selection,
    serviceMode: isVoiceInputByokMode() ? 'byok' : 'cindy',
  });
  return orderVoiceInputProvidersByHealth('asr', chain);
}

function resolveVoiceInputRefinerProfile(): VoiceInputRefinerProfile {
  const selection = readActiveVoiceInputModelSelection('resolve-refiner-profile');
  const profile = getVoiceInputRefinerProfile(selection.refinerProvider);
  return selection.refinerModel ? { ...profile, model: selection.refinerModel } : profile;
}

function resolveVoiceInputRefinerChainProfiles(
  selection: VoiceInputModelSelection = readActiveVoiceInputModelSelection('resolve-refiner-chain'),
): VoiceInputRefinerProfile[] {
  return selection.refinerProviderChain.map((kind) => {
    const profile = getVoiceInputRefinerProfile(kind);
    return kind === selection.refinerProvider && selection.refinerModel
      ? { ...profile, model: selection.refinerModel }
      : profile;
  });
}

async function resolveVoiceInputRefinerChainForRuntime(
  useCindyVoiceService = false,
): Promise<VoiceInputRefinerChainRuntimeResolution> {
  const selection = readActiveVoiceInputModelSelection('resolve-refiner-chain-runtime');
  if (useCindyVoiceService) {
    const managedProfile = getVoiceInputRefinerProfile(DEFAULT_VOICE_INPUT_REFINER_PROVIDER_KIND);
    const managedReadiness = await getVoiceInputRefinerReadiness(managedProfile, true);
    return {
      refinerChainProfiles: [managedProfile],
      refinerReadinessList: [managedReadiness],
      readyRefinerProfiles: managedReadiness.ok ? [managedProfile] : [],
    };
  }
  const configuredProfiles = resolveVoiceInputRefinerChainProfiles(selection);
  const configuredReadinessList = await Promise.all(
    configuredProfiles.map((profile) => getVoiceInputRefinerReadiness(profile, false)),
  );
  const profilesByProvider = new Map(
    configuredProfiles.map((profile) => [profile.id as VoiceInputRefinerProviderKind, profile]),
  );
  const readinessByProvider = new Map(
    configuredReadinessList.map((readiness) => [readiness.provider, readiness]),
  );
  const orderedProviders = orderVoiceInputRefinerChainForRuntime(selection, configuredReadinessList);
  const refinerChainProfiles: VoiceInputRefinerProfile[] = [];
  const refinerReadinessList: VoiceInputRefinerReadiness[] = [];
  for (const provider of orderedProviders) {
    const profile = profilesByProvider.get(provider);
    const readiness = readinessByProvider.get(provider);
    if (!profile || !readiness) continue;
    if (isUtilityRouteDisabled(profile)) {
      log.info('refiner profile skipped: disabled in settings', {
        profileId: profile.id,
        model: profile.model,
      });
      continue;
    }
    if (isUtilityRoutePaymentRequired(profile)) {
      log.info('refiner profile skipped: paid entitlement required', {
        profileId: profile.id,
        model: profile.model,
      });
      continue;
    }
    refinerChainProfiles.push(profile);
    refinerReadinessList.push(readiness);
  }
  return {
    refinerChainProfiles,
    refinerReadinessList,
    readyRefinerProfiles: refinerChainProfiles.filter((_, index) => refinerReadinessList[index].ok),
  };
}

function readEnvSecret(...names: string[]): string | null {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return null;
}

function readElevenLabsApiKey(): string | null {
  return readEnvSecret('XDT_ELEVENLABS_API_KEY', 'ELEVENLABS_API_KEY');
}

function readElevenLabsBaseUrl(): string | undefined {
  return process.env.XDT_ELEVENLABS_BASE_URL?.trim() || process.env.ELEVENLABS_BASE_URL?.trim() || undefined;
}

function readLiteLlmProxyConfig(): { proxyApiKey: string | null; proxyBaseUrl: string } {
  return {
    proxyApiKey: readOwnerScopedXdGatewayKey(),
    proxyBaseUrl: claudeUpstreamEndpoint().trim(),
  };
}

async function getVoiceInputRefinerReadiness(
  profile: VoiceInputRefinerProfile,
  useCindyVoiceService = false,
): Promise<VoiceInputRefinerReadiness> {
  if (useCindyVoiceService) {
    if (isCindyVoiceServiceReady()) {
      return {
        ok: true,
        provider: profile.id as VoiceInputRefinerProviderKind,
        model: profile.model,
        auth: profile.auth,
        settingsTab: profile.settingsTab,
      };
    }
    return {
      ok: false,
      provider: profile.id as VoiceInputRefinerProviderKind,
      model: profile.model,
      auth: profile.auth,
      settingsTab: profile.settingsTab,
      error: CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE,
    };
  }
  if (profile.auth === 'codex') {
    const codexAuthState = await desktopCodexAuthAdapter.getState();
    return {
      ok: codexAuthState.authenticated,
      provider: profile.id as VoiceInputRefinerProviderKind,
      model: profile.model,
      auth: 'codex',
      settingsTab: profile.settingsTab,
      error: codexAuthState.authenticated ? undefined : profile.missingCredentialMessage,
      authErrorReason: codexAuthState.authenticated ? undefined : codexAuthState.errorReason,
    };
  }

  const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
  const ok = Boolean(proxyApiKey && proxyBaseUrl);
  return {
    ok,
    provider: profile.id as VoiceInputRefinerProviderKind,
    model: profile.model,
    auth: 'api-key',
    settingsTab: profile.settingsTab,
    error: ok ? undefined : profile.missingCredentialMessage,
  };
}

function assertRefinerRouteAvailable(profile: VoiceInputRefinerProfile): void {
  if (isUtilityRouteDisabled(profile)) {
    throw new Error('voice refiner route disabled in settings');
  }
  if (!isActiveCatalogVoiceRefinerProfile(profile)) {
    throw new Error('voice refiner catalog route unavailable');
  }
  if (isUtilityRoutePaymentRequired(profile)) {
    throw new Error('voice refiner route requires paid entitlement');
  }
}

function assertVoiceInputOwnerScopeCurrent(ownerScopeKey: string, chainSnapshot?: string): void {
  if (
    isAppSessionBoundaryPending()
    || activeOwnerScopeKey() !== ownerScopeKey
    || (chainSnapshot !== undefined && getEffectiveAuxiliaryModelChainSnapshot() !== chainSnapshot)
  ) {
    throw new Error('voice input owner scope changed');
  }
}

function guardRefinerClientAgainstUnavailableRoute(
  profile: VoiceInputRefinerProfile,
  client: TextModelClient,
): TextModelClient {
  return {
    requestJson: (input) => {
      try {
        assertRefinerRouteAvailable(profile);
      } catch (error) {
        return Promise.reject(error);
      }
      return client.requestJson(input);
    },
  };
}

function createVoiceInputTextModelClient(
  profile: VoiceInputRefinerProfile,
  options?: {
    onUsage?: (usage: {
      promptTokens?: number;
      completionTokens?: number;
      cachedTokens?: number;
      servedModel?: string;
    }) => void;
    timeoutMs?: number;
    voiceContext?: CindyVoiceRunContext;
    beforeDispatch?: () => void;
  },
): TextModelClient {
  if (options?.voiceContext) {
    return new LiteLlmTextModelClient({
      requestTargetProvider: (targetOptions) => options.voiceContext!.createRefinerTarget(
        CINDY_MANAGED_REFINER_PROVIDER,
        targetOptions,
      ),
      onUsage: options.onUsage,
      timeoutMs: options.timeoutMs,
      beforeDispatch: options.beforeDispatch,
    });
  }
  if (profile.transport === 'codex-responses') {
    return new CodexResponsesTextModelClient({
      accessTokenProvider: () => desktopCodexAuthAdapter.getAccessToken(),
      accountIdProvider: () => desktopCodexAuthAdapter.getAccountId(),
      onUsage: options?.onUsage,
      timeoutMs: options?.timeoutMs,
      onAuthInvalidated: (reason) => {
        void desktopCodexAuthAdapter.invalidate(reason);
      },
      beforeDispatch: options?.beforeDispatch,
    });
  }

  if (profile.transport === 'litellm-chat-completions') {
    const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
    if (!proxyApiKey || !proxyBaseUrl) throw new Error(profile.missingCredentialMessage);
    return new LiteLlmTextModelClient({
      proxyApiKey,
      baseUrl: proxyBaseUrl,
      onUsage: options?.onUsage,
      timeoutMs: options?.timeoutMs,
      beforeDispatch: options?.beforeDispatch,
    });
  }

  throw new Error(`Unsupported voice input refiner transport ${profile.transport}`);
}

function resolveServedRefinerProviderForUsage(
  servedModel: string,
): VoiceInputRefinerProviderKind | null {
  const normalized = servedModel.trim().toLowerCase();
  if (!normalized) return null;
  const profiles = getVoiceInputRefinerProfiles();
  const match = profiles.find(
    (profile) => profile.transport === 'litellm-chat-completions' && profile.model.toLowerCase() === normalized,
  ) ?? profiles.find((profile) => profile.model.toLowerCase() === normalized);
  return match ? (match.id as VoiceInputRefinerProviderKind) : null;
}

function warmManagedRefinerPromptCache(
  voiceContext: CindyVoiceRunContext,
  refiner: DictationRefiner,
  cacheScope: string,
): void {
  try {
    const request = refiner.buildWarmupRequest();
    const promptCacheKey = makeRefinerPromptCacheKey({
      model: CINDY_MANAGED_REFINER_PROVIDER,
      schemaName: 'dictation_refinement',
      promptVersion: request.promptVersion,
      system: request.system,
      scope: cacheScope,
    });
    void voiceContext
      .warmRefiner({
        system: request.system,
        user: { schemaName: 'dictation_refinement', input: request.user },
        promptCacheKey,
      })
      .then(() => {
        log.debug('managed refiner prompt cache warmed', { promptCacheKey });
      })
      .catch((error) => {
        log.debug('managed refiner warmup failed (non-fatal)', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  } catch (error) {
    log.debug('managed refiner warmup skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function prewarmVoiceInputRefiner(profiles: readonly VoiceInputRefinerProfile[]): Promise<void> {
  if (!isVoiceInputByokMode()) return;
  const warmups: Array<Promise<void>> = [];
  for (const transport of collectRefinerPrewarmTransports(profiles)) {
    if (transport === 'codex-responses') {
      warmups.push(prewarmCodexResponsesEndpoint());
    } else if (transport === 'litellm-chat-completions') {
      const { proxyBaseUrl } = readLiteLlmProxyConfig();
      if (proxyBaseUrl) warmups.push(prewarmLiteLlmRefinerEndpoint(proxyBaseUrl));
    }
  }
  await Promise.all(warmups);
}

function readCurrentAsrRecognitionHints(): AsrRecognitionHints | undefined {
  const settings = voiceInputDataStore.getSettings?.();
  const history = voiceInputDataStore.getHistory?.(6) ?? [];
  const hints = buildAsrRecognitionHints({
    dictionaryEntries: settings?.dictionaryEntries,
    recentHistory: history.map((entry) => entry.text),
    recentHistoryOrder: 'newest-first',
  });
  return hasAsrRecognitionHints(hints) ? hints : undefined;
}

function buildRealtimeAsrProviderOptions(
  profile: VoiceInputAsrProfile,
  sourceLanguage: string | undefined,
  accessTokenProvider: () => Promise<string | null>,
  proxyBaseUrl?: string,
  connectionProvider?: () => Promise<CindyVoiceAsrConnection>,
  proxyHintUrl?: string,
  recognitionHints?: AsrRecognitionHints,
): RealtimeAsrWebSocketProviderOptions {
  if (profile.mode !== 'realtime-websocket' || !profile.realtime) {
    throw new Error(`Voice input provider ${profile.id} is not a realtime ASR provider.`);
  }
  const options: RealtimeAsrWebSocketProviderOptions = {
    accessTokenProvider,
    model: profile.model,
    sourceLanguage,
    recognitionHints,
    pcmSampleRate: profile.realtime.pcmSampleRate,
    protocolProfile: profile.realtime.protocolProfile,
    providerKind: profile.id,
    missingCredentialMessage: profile.missingCredentialMessage,
    errorFallbackMessage: profile.errorFallbackMessage,
    connectionProvider,
    proxyHintUrl,
  };
  if (profile.realtime.endpointPath && !connectionProvider) {
    if (!proxyBaseUrl) throw new Error(`Proxy base URL is required for voice input provider ${profile.id}.`);
    options.realtimeUrl = buildLiteLlmRealtimeWebSocketUrl(proxyBaseUrl, profile.realtime.endpointPath);
    options.extraHeaders = liteLlmRealtimeHeaders(profile);
  }
  return options;
}

function buildCustomRealtimeAsrProviderOptions(
  config: VoiceInputCustomAsrConfig,
  sourceLanguage: string | undefined,
  recognitionHints?: AsrRecognitionHints,
): RealtimeAsrWebSocketProviderOptions {
  const profile = getVoiceInputAsrProfile('custom-realtime-asr');
  const openAiProtocol = config.protocol === 'openai-realtime';
  const apiKey = getProviderSecretStore().get('voice-asr');
  const ownerIdentity = getActiveAppSession().dataOwnerId ?? 'local';
  return {
    accessTokenProvider: () => Promise.resolve(apiKey),
    credentialCacheKey: apiKey
      ? `custom-asr-${ownerIdentity}-${customAsrCredentialRevision}`
      : '',
    model: config.model,
    realtimeUrl: resolveVoiceInputCustomAsrWebsocketUrl(config),
    sourceLanguage,
    recognitionHints,
    pcmSampleRate: openAiProtocol ? 24_000 : 16_000,
    protocolProfile: openAiProtocol ? 'openai-transcription-manual' : 'qwen-asr-server-vad',
    providerKind: 'custom-realtime-asr',
    missingCredentialMessage: profile.missingCredentialMessage,
    errorFallbackMessage: profile.errorFallbackMessage,
    redactUpstreamErrors: true,
  };
}

let inFlightPrewarm: Promise<void> | null = null;
let inFlightPrewarmKey = '';
let lastPrewarmAt = 0;
let lastPrewarmKey = '';
const PREWARM_THROTTLE_MS = 5_000;
const PRESS_PREWARM_TTL_MS = 8_000;
const disableRealtimePreconnect = process.env.XDT_VOICE_INPUT_DISABLE_PRECONNECT === '1';

type PressPrewarmedManagedSession = {
  ownerScopeKey: ReturnType<typeof activeOwnerScopeKey>;
  asrLanguageHint: string | undefined;
  canRefine: boolean;
  asrChainKey: string;
  voiceContext: CindyVoiceRunContext;
  provider: FallbackAsrProvider;
  startPromise: Promise<void>;
  connectedEvent: AsrEvent | null;
  failed: boolean;
  claimed: boolean;
  timer: ReturnType<typeof setTimeout>;
};

let pendingPressPrewarm: PressPrewarmedManagedSession | null = null;
let pressPrewarmGeneration = 0;
let connectingDictationProviders = 0;

class ClaimedPrewarmAsrProvider implements AsrProvider {
  private readonly inner: FallbackAsrProvider;
  private readonly startPromise: Promise<void>;
  private bufferedConnectedEvent: AsrEvent | null;
  private startedOnce = false;
  private eventCallback: (event: AsrEvent) => void = () => {};

  constructor(
    inner: FallbackAsrProvider,
    startPromise: Promise<void>,
    connectedEvent: AsrEvent | null,
  ) {
    this.inner = inner;
    this.startPromise = startPromise;
    this.bufferedConnectedEvent = connectedEvent;
    this.inner.onEvent((event) => {
      if (this.startedOnce) {
        this.eventCallback(event);
      } else if (event.type === 'connected' && !this.bufferedConnectedEvent) {
        this.bufferedConnectedEvent = event;
      }
    });
  }

  get activeProviderKind(): VoiceInputProviderKind | null {
    return this.inner.activeProviderKind;
  }

  get endpointing(): NonNullable<AsrProvider['endpointing']> {
    return this.inner.endpointing;
  }

  get recover(): (() => Promise<void>) | undefined {
    const fn = this.inner.recover;
    return typeof fn === 'function' ? () => fn.call(this.inner) : undefined;
  }

  get rotateSession(): (() => Promise<void>) | undefined {
    const fn = this.inner.rotateSession;
    return typeof fn === 'function' ? () => fn.call(this.inner) : undefined;
  }

  async start(): Promise<void> {
    if (!this.startedOnce) {
      this.startedOnce = true;
      await this.startPromise;
      if (this.bufferedConnectedEvent) {
        const connected = this.bufferedConnectedEvent;
        this.bufferedConnectedEvent = null;
        this.eventCallback(connected);
      }
      return;
    }
    await this.inner.start();
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    this.inner.appendAudio(chunk, trace);
  }

  flushAudio(): Promise<void> {
    return this.inner.flushAudio();
  }

  stop(): Promise<void> {
    return this.inner.stop();
  }

  dispose(): Promise<void> {
    return this.inner.dispose();
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.eventCallback = callback;
  }
}

export function discardManagedVoiceInputPressPrewarm(reason = 'discarded'): void {
  pressPrewarmGeneration++;
  const entry = pendingPressPrewarm;
  if (!entry) return;
  pendingPressPrewarm = null;
  clearTimeout(entry.timer);
  if (entry.claimed) return;
  log.debug('discarding unclaimed press-triggered ASR prewarm', { reason });
  void entry.provider.stop()
    .catch(() => undefined)
    .then(() => entry.provider.dispose?.())
    .catch(() => undefined);
}

async function prewarmManagedVoiceInputOnPress(options?: {
  sourceLanguage?: string;
  refinementEnabled?: boolean;
}): Promise<void> {
  if (disableRealtimePreconnect || connectingDictationProviders > 0) return;
  if (isVoiceInputByokMode() || !isCindyVoiceServiceReady()) return;
  const offlineMode = resolveOfflineVoiceInputMode();
  if (offlineMode === 'always' || offlineMode === 'blocked') return;
  if (!canSuspendVoiceConversationForDictation() || activeByWebContentsId.size > 0) return;

  const ownerScopeKey = activeOwnerScopeKey();
  const storedSettings = voiceInputDataStore.getSettings();
  const asrLanguageHint = resolveAsrLanguageHint(options?.sourceLanguage ?? storedSettings.language);
  const canRefine = (options?.refinementEnabled ?? storedSettings.refinementEnabled) !== false;
  const generation = ++pressPrewarmGeneration;
  const cloudAsrChain = await resolveStartableAsrChain();
  const modeAfterAsrResolution = resolveOfflineVoiceInputMode();
  if (modeAfterAsrResolution === 'always' || modeAfterAsrResolution === 'blocked') {
    discardManagedVoiceInputPressPrewarm('offline_asr_mode_changed');
    return;
  }
  if (generation !== pressPrewarmGeneration || cloudAsrChain.length === 0) return;
  const parallelSherpaAvailable = offlineMode === 'fallback'
    && typeof getLocalAsrService().getEngine === 'function';
  const startableAsrChain = offlineMode === 'fallback' && !parallelSherpaAvailable
    ? [...cloudAsrChain, LOCAL_ASR_PROVIDER_KIND]
    : cloudAsrChain;
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) return;
  if (!canSuspendVoiceConversationForDictation() || activeByWebContentsId.size > 0) return;

  const asrChainKey = startableAsrChain.join(',');
  if (
    pendingPressPrewarm
    && !pendingPressPrewarm.failed
    && !pendingPressPrewarm.claimed
    && pendingPressPrewarm.ownerScopeKey === ownerScopeKey
    && pendingPressPrewarm.asrLanguageHint === asrLanguageHint
    && pendingPressPrewarm.canRefine === canRefine
    && pendingPressPrewarm.asrChainKey === asrChainKey
  ) {
    return;
  }

  discardManagedVoiceInputPressPrewarm('replaced');

  const voiceContext = new CindyVoiceRunContext(
    asrLanguageHint,
    canRefine ? CINDY_MANAGED_REFINER_PROVIDER : undefined,
  );
  const provider = new FallbackAsrProvider(startableAsrChain.map((kind) => ({
    kind,
    lastResort: kind === LOCAL_ASR_PROVIDER_KIND,
    create: () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
        throw new Error('Voice input account changed during press prewarm.');
      }
      return createVoiceInputProvider(kind, asrLanguageHint, voiceContext);
    },
  })), {
    hedgeDelayMs: null,
    sharedAccountRateLimit: true,
  });

  const entry: PressPrewarmedManagedSession = {
    ownerScopeKey,
    asrLanguageHint,
    canRefine,
    asrChainKey,
    voiceContext,
    provider,
    startPromise: Promise.resolve(),
    connectedEvent: null,
    failed: false,
    claimed: false,
    timer: setTimeout(() => {
      if (pendingPressPrewarm === entry) {
        discardManagedVoiceInputPressPrewarm('ttl_expired');
      }
    }, PRESS_PREWARM_TTL_MS),
  };
  provider.onEvent((event) => {
    if (!entry.claimed && (event.type === 'error' || event.type === 'disconnected')) {
      entry.failed = true;
      entry.connectedEvent = null;
      if (pendingPressPrewarm === entry) {
        discardManagedVoiceInputPressPrewarm('connection_lost');
      }
      return;
    }
    if (!entry.claimed && event.type === 'connected' && !entry.connectedEvent) {
      entry.connectedEvent = event;
    }
  });
  pendingPressPrewarm = entry;
  log.debug('starting press-triggered managed ASR prewarm', {
    asrChain: startableAsrChain,
    asrLanguageHint: asrLanguageHint ?? '<auto-detect>',
    canRefine,
  });
  entry.startPromise = provider.start().catch((error) => {
    entry.failed = true;
    if (pendingPressPrewarm === entry) {
      discardManagedVoiceInputPressPrewarm('start_failed');
    }
    if (!entry.claimed) {
      log.debug('press-triggered managed ASR prewarm failed (non-fatal)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  });
  void entry.startPromise.catch(() => undefined);
}

function claimManagedVoiceInputPressPrewarm(criteria: {
  ownerScopeKey: ReturnType<typeof activeOwnerScopeKey>;
  asrLanguageHint: string | undefined;
  canRefine: boolean;
  asrChainKey: string;
}): { voiceContext: CindyVoiceRunContext; provider: ClaimedPrewarmAsrProvider } | null {
  pressPrewarmGeneration++;
  const entry = pendingPressPrewarm;
  if (!entry) return null;
  if (
    entry.failed
    || entry.claimed
    || entry.ownerScopeKey !== criteria.ownerScopeKey
    || entry.asrLanguageHint !== criteria.asrLanguageHint
    || entry.canRefine !== criteria.canRefine
    || entry.asrChainKey !== criteria.asrChainKey
  ) {
    discardManagedVoiceInputPressPrewarm('mismatch');
    return null;
  }
  pendingPressPrewarm = null;
  entry.claimed = true;
  clearTimeout(entry.timer);
  log.debug('claimed press-triggered managed ASR prewarm', {
    connected: Boolean(entry.connectedEvent),
  });
  return {
    voiceContext: entry.voiceContext,
    provider: new ClaimedPrewarmAsrProvider(
      entry.provider,
      entry.startPromise,
      entry.connectedEvent,
    ),
  };
}

export async function prewarmVoiceInputProvider(options?: {
  sourceLanguage?: string;
  refinementEnabled?: boolean;
  pressTriggered?: boolean;
}): Promise<void> {
  const offlineMode = resolveOfflineVoiceInputMode();
  if (offlineMode === 'always') {
    void getLocalAsrService().warm(resolveAsrLanguageHint(options?.sourceLanguage)).catch((error) => {
      log.debug('offline voice model warm failed (non-fatal)', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return;
  }
  if (offlineMode === 'blocked') return;
  if (process.platform === 'darwin') {
    const localeContext = resolveDesktopSpeechLocaleContext(
      options?.sourceLanguage ?? voiceInputDataStore.getSettings().language,
    );
    warmMacOnDeviceSpeechHelper(localeContext.locale);
  }
  if (offlineMode === 'fallback' && options?.pressTriggered && typeof getLocalAsrService().warm === 'function') {
    void getLocalAsrService().warm(resolveAsrLanguageHint(options?.sourceLanguage)).catch((error) => {
      log.debug('hybrid offline voice model warm failed (non-fatal)', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  if (options?.pressTriggered) {
    void prewarmManagedVoiceInputOnPress(options);
  }
  const now = Date.now();
  const provider = resolveVoiceInputAsrChain()[0] ?? resolveVoiceInputProviderKind();
  const profile = getVoiceInputAsrProfile(provider);
  const byokMode = isVoiceInputByokMode();
  if (!byokMode && !isManagedVoiceAsrProfile(profile)) {
    return;
  }
  const sourceLanguage = options?.sourceLanguage;
  const refinementEnabled = options?.refinementEnabled !== false;
  let refinerProfile = resolveVoiceInputRefinerProfile();
  let refinerPrewarmProfiles: readonly VoiceInputRefinerProfile[] = [refinerProfile];
  if (refinementEnabled) {
    try {
      const resolution = await resolveVoiceInputRefinerChainForRuntime(!byokMode);
      refinerProfile = resolution.readyRefinerProfiles[0]
        ?? resolution.refinerChainProfiles[0]
        ?? refinerProfile;
      if (resolution.refinerChainProfiles.length > 0) {
        refinerPrewarmProfiles = resolution.refinerChainProfiles;
      }
    } catch (error) {
      log.debug('refiner prewarm routing failed (non-fatal)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const modeAfterRefinerResolution = resolveOfflineVoiceInputMode();
  if (modeAfterRefinerResolution === 'always' || modeAfterRefinerResolution === 'blocked') return;
  const asrLanguageHint = resolveAsrLanguageHint(sourceLanguage);
  const providerLanguageKey = `${provider}:${asrLanguageHint ?? 'auto'}`;
  const prewarmKey = `${providerLanguageKey}:refine-${refinementEnabled ? `${refinerProfile.id}:${refinerProfile.model}` : 'off'}`;
  const hasExplicitLanguage = sourceLanguage !== undefined;
  const providerPrefix = `${provider}:`;
  const lastProviderLanguageKey = lastPrewarmKey.split(':refine-')[0] ?? '';
  if (inFlightPrewarm && inFlightPrewarmKey === prewarmKey) return inFlightPrewarm;
  if (
    isRealtimeAsrProvider(provider) &&
    !hasExplicitLanguage &&
    lastProviderLanguageKey.startsWith(providerPrefix) &&
    lastProviderLanguageKey !== providerLanguageKey
  ) {
    return profile.auth === 'codex'
      ? desktopCodexAuthAdapter.getAccessToken().then(() => undefined)
      : Promise.resolve();
  }
  if (prewarmKey === lastPrewarmKey && now - lastPrewarmAt < PREWARM_THROTTLE_MS) return Promise.resolve();
  lastPrewarmAt = now;
  lastPrewarmKey = prewarmKey;

  const currentPrewarm = (async () => {
    try {
      const refinerPrewarm = refinementEnabled
        ? prewarmVoiceInputRefiner(refinerPrewarmProfiles)
        : Promise.resolve();
      if (byokMode && profile.mode === 'realtime-websocket' && profile.realtime?.prewarmable && !disableRealtimePreconnect) {
        const modeBeforeAsrPrewarm = resolveOfflineVoiceInputMode();
        if (modeBeforeAsrPrewarm === 'always' || modeBeforeAsrPrewarm === 'blocked') return;
        const recognitionHints = readCurrentAsrRecognitionHints();
        if (provider === 'custom-realtime-asr') {
          const customAsr = readActiveVoiceInputModelSelection('custom-asr-prewarm').customAsr;
          if (customAsr && !isCustomHttpBatchAsrProtocol(customAsr.protocol)) {
            const customAsrKey = getProviderSecretStore().get('voice-asr');
            if (customAsrKey) {
              await prewarmRealtimeAsrWebSocketSession(buildCustomRealtimeAsrProviderOptions(
                customAsr,
                asrLanguageHint,
                recognitionHints,
              ));
            }
          }
        } else if (profile.auth === 'codex') {
          const token = await desktopCodexAuthAdapter.getAccessToken();
          const modeAfterToken = resolveOfflineVoiceInputMode();
          if (token && modeAfterToken !== 'always' && modeAfterToken !== 'blocked') {
            await prewarmRealtimeAsrWebSocketSession(buildRealtimeAsrProviderOptions(
              profile,
              asrLanguageHint,
              () => Promise.resolve(token),
              undefined,
              undefined,
              undefined,
              recognitionHints,
            ));
          }
        } else if (profile.realtime.endpointPath) {
          const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
          if (proxyApiKey && proxyBaseUrl) {
            await prewarmRealtimeAsrWebSocketSession(buildRealtimeAsrProviderOptions(
              profile,
              asrLanguageHint,
              () => Promise.resolve(proxyApiKey),
              proxyBaseUrl,
              undefined,
              undefined,
              recognitionHints,
            ));
          }
        }
      }
      await refinerPrewarm;
    } catch (error) {
      log.debug('prewarm failed (non-fatal)', {
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })().finally(() => {
    if (inFlightPrewarm === currentPrewarm) {
      inFlightPrewarm = null;
      inFlightPrewarmKey = '';
    }
  });
  inFlightPrewarm = currentPrewarm;
  inFlightPrewarmKey = prewarmKey;
  return inFlightPrewarm;
}

type AsrCredentialReadiness = {
  ok: boolean;
  error?: string;
  authErrorReason?: string;
  failureReason?: VoiceInputReadiness['failureReason'];
  gatewayConflict?: true;
};

async function getAsrProfileCredentialReadiness(profile: VoiceInputAsrProfile): Promise<AsrCredentialReadiness> {
  if (!isVoiceInputByokMode()) {
    if (isManagedVoiceAsrProfile(profile)) {
      if (isCindyVoiceServiceReady()) return { ok: true };
      return { ok: false, error: CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE };
    }
    return { ok: false, error: CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE };
  }

  if (profile.mode === 'local-offline') {
    return getLocalAsrService().isReady() ? { ok: true } : { ok: false, error: profile.missingCredentialMessage };
  }

  if (profile.id === 'custom-realtime-asr') {
    const customAsr = readActiveVoiceInputModelSelection('custom-asr-readiness').customAsr;
    if (!customAsr) {
      return {
        ok: false,
        error: profile.missingCredentialMessage,
        failureReason: 'custom-asr-config-missing',
      };
    }
    if (isCustomHttpBatchAsrProtocol(customAsr.protocol)) {
      let resolved: ReturnType<typeof resolveActiveCustomHttpBatchConnection>;
      try {
        resolved = resolveActiveCustomHttpBatchConnection(customAsr);
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : profile.missingCredentialMessage,
          failureReason: 'custom-asr-provider-unavailable',
        };
      }
      return resolved.ok
        ? { ok: true }
        : {
            ok: false,
            error: resolved.error,
            failureReason: resolved.failureReason,
            gatewayConflict: resolved.gatewayConflict,
          };
    }
    const hasCustomAsrKey = getProviderSecretStore().has('voice-asr');
    return {
      ok: hasCustomAsrKey,
      error: hasCustomAsrKey ? undefined : profile.missingCredentialMessage,
      failureReason: hasCustomAsrKey ? undefined : 'custom-asr-key-missing',
    };
  }
  if (profile.id === 'openai-realtime-whisper') {
    return {
      ok: false,
      error: 'Codex sign-in cannot be used as an OpenAI API Realtime credential.',
      failureReason: 'codex-realtime-unsupported',
    };
  }

  if (profile.auth === 'codex') {
    const codexAuthState = await desktopCodexAuthAdapter.getState();
    return {
      ok: codexAuthState.authenticated,
      error: codexAuthState.authenticated ? undefined : profile.missingCredentialMessage,
      authErrorReason: codexAuthState.authenticated ? undefined : codexAuthState.errorReason,
    };
  }

  if (profile.mode === 'elevenlabs-realtime') {
    const hasDirectElevenLabs = Boolean(readElevenLabsApiKey());
    return {
      ok: hasDirectElevenLabs,
      error: hasDirectElevenLabs ? undefined : profile.missingCredentialMessage,
    };
  }

  const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
  const hasProxy = Boolean(proxyApiKey && proxyBaseUrl);
  return {
    ok: hasProxy,
    error: hasProxy ? undefined : profile.missingCredentialMessage,
  };
}

function toVoiceInputReadiness(
  provider: VoiceInputProviderKind,
  profile: VoiceInputAsrProfile,
  credential: AsrCredentialReadiness,
  serviceMode: VoiceInputServiceMode,
): VoiceInputReadiness {
  return {
    ok: credential.ok,
    serviceMode,
    provider,
    providerModel: resolveVoiceInputProviderModel(provider),
    auth: profile.auth,
    settingsTab: profile.settingsTab,
    error: credential.error,
    authErrorReason: credential.authErrorReason,
    failureReason: credential.failureReason,
  };
}

const LOCAL_ASR_PROVIDER_KIND: VoiceInputProviderKind = 'local-sherpa-onnx';
const HYBRID_SHERPA_PARTIAL_INTERVAL_MS = 450;

function resolveDesktopSpeechLocaleContext(explicitLanguage?: string): {
  appLanguage: string;
  deviceLanguageTag: string | null;
  recentTexts: string[];
  locale: string;
} {
  const appLanguage = app.getLocale?.() || 'en';
  const preferred = app.getPreferredSystemLanguages?.().find((language) => language.trim().length > 0)?.trim();
  const deviceLanguageTag = preferred || app.getSystemLocale?.() || null;
  const history = voiceInputDataStore.getHistory?.(8) ?? [];
  const recentTexts = history.map((entry) => entry.text);
  const locale = resolveDesktopOnDeviceSpeechLocale({
    explicitLocale: explicitLanguage,
    appLanguage,
    deviceLanguageTag,
    recentTexts,
  });
  return { appLanguage, deviceLanguageTag, recentTexts, locale };
}

function createDesktopHybridSherpaProvider(language: string | undefined): AsrProvider | null {
  const localAsr = getLocalAsrService();
  if (!localAsr.isReady() || typeof localAsr.getEngine !== 'function') return null;
  return new LocalSherpaAsrProvider({
    engine: localAsr.getEngine(),
    language,
    partialIntervalMs: HYBRID_SHERPA_PARTIAL_INTERVAL_MS,
  });
}

function resolveOfflineVoiceInputMode(): 'off' | 'fallback' | 'always' | 'blocked' {
  const settings = voiceInputDataStore.getSettings();
  const localAsr = getLocalAsrService();
  if (!settings.offlineAsrEnabled || !localAsr.supported) return 'off';
  if (settings.offlineAsrAlwaysLocal && !localAsr.isReady()) return 'blocked';
  if (!localAsr.isReady()) return 'off';
  return settings.offlineAsrAlwaysLocal ? 'always' : 'fallback';
}

async function getVoiceInputReadiness(): Promise<VoiceInputReadiness> {
  const serviceMode: VoiceInputServiceMode = isVoiceInputByokMode() ? 'byok' : 'cindy';
  const offlineMode = resolveOfflineVoiceInputMode();
  const localReadiness = () => toVoiceInputReadiness(
    LOCAL_ASR_PROVIDER_KIND,
    getVoiceInputAsrProfile(LOCAL_ASR_PROVIDER_KIND),
    offlineMode === 'blocked'
      ? { ok: false, error: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE, failureReason: 'local-asr-model-unavailable' }
      : { ok: true },
    serviceMode,
  );
  if (offlineMode === 'always' || offlineMode === 'blocked') return localReadiness();
  const primary = resolveVoiceInputProviderKind();
  const primaryProfile = getVoiceInputAsrProfile(primary);
  const customCredential = primary === 'custom-realtime-asr'
    ? await getAsrProfileCredentialReadiness(primaryProfile)
    : undefined;
  if (customCredential?.gatewayConflict) {
    return toVoiceInputReadiness(primary, primaryProfile, customCredential, serviceMode);
  }
  for (const kind of resolveVoiceInputAsrChain()) {
    const profile = getVoiceInputAsrProfile(kind);
    const credential = (kind === primary ? customCredential : undefined)
      ?? await getAsrProfileCredentialReadiness(profile);
    if (credential.ok || credential.gatewayConflict) {
      return toVoiceInputReadiness(kind, profile, credential, serviceMode);
    }
  }
  if (offlineMode === 'fallback') return localReadiness();
  return toVoiceInputReadiness(
    primary,
    primaryProfile,
    customCredential ?? await getAsrProfileCredentialReadiness(primaryProfile),
    serviceMode,
  );
}

function asrProfileRouteProviderId(profile: VoiceInputAsrProfile): string | null {
  if (profile.id.startsWith('litellm-')) return 'xd';
  if (profile.auth === 'codex' || profile.id.startsWith('openai-')) return 'openai';
  return null;
}

function isAsrProfileRouteDisabled(profile: VoiceInputAsrProfile): boolean {
  const routeProviderId = asrProfileRouteProviderId(profile);
  return !!routeProviderId && isProviderModelRouteDisabled(routeProviderId, profile.model);
}

async function resolveStartableAsrChain(): Promise<VoiceInputProviderKind[]> {
  const byokMode = isVoiceInputByokMode();
  const startable: VoiceInputProviderKind[] = [];
  for (const kind of resolveVoiceInputAsrChain()) {
    const profile = getVoiceInputAsrProfile(kind);
    if (!byokMode && !isManagedVoiceAsrProfile(profile)) continue;
    if (byokMode && isAsrProfileRouteDisabled(profile)) continue;
    const credential = await getAsrProfileCredentialReadiness(profile);
    if (credential.ok) startable.push(kind);
  }
  return startable;
}

function readMicrophonePermissionSnapshot(): VoiceInputMicrophonePermissionCache {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return { ok: true, status: 'granted' };
  }
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (rendererVerifiedMicrophonePermission && isExplicitMicrophonePermissionDenied(status)) {
    rendererVerifiedMicrophonePermission = false;
  }
  return resolveMicrophonePermissionSnapshot(
    status,
    rendererVerifiedMicrophonePermission,
    process.platform,
  );
}

function refreshMicrophonePermissionCache(): VoiceInputMicrophonePermissionCache {
  cachedMicrophonePermission = readMicrophonePermissionSnapshot();
  publishMicrophonePermissionSnapshot(cachedMicrophonePermission);
  return cachedMicrophonePermission;
}

function getCachedMicrophonePermission(): VoiceInputMicrophonePermissionCache {
  return cachedMicrophonePermission ?? refreshMicrophonePermissionCache();
}

function getVoiceInputSystemPermissions(): VoiceInputSystemPermissions {
  return {
    microphone: getCachedMicrophonePermission(),
    inputMonitoring: getVoiceInputInputMonitoringPermissionCachedSnapshot(),
    accessibility: getVoiceInputAccessibilityPermissionSnapshot(),
  };
}

async function refreshVoiceInputSystemPermissions(): Promise<VoiceInputSystemPermissions> {
  refreshMicrophonePermissionCache();
  const inputMonitoring = await refreshVoiceInputInputMonitoringPermissionSnapshot();
  return {
    microphone: getCachedMicrophonePermission(),
    inputMonitoring,
    accessibility: getVoiceInputAccessibilityPermissionSnapshot(),
  };
}

async function refreshVoiceInputReadinessCache(reason: string): Promise<VoiceInputReadiness> {
  readActiveVoiceInputModelSelection(`readiness:${reason}`);
  if (readinessRefreshPromise) return readinessRefreshPromise;
  const generation = readinessGeneration;
  const owner = activeOwnerScopeKey();
  readinessRefreshPromise = getVoiceInputReadiness()
    .then((readiness) => {
      const current = generation === readinessGeneration && owner === activeOwnerScopeKey()
        && !isAppSessionBoundaryPending();
      if (current) {
        cachedVoiceInputReadiness = readiness;
        cachedVoiceInputReadinessOwner = owner;
      }
      log.debug('voice input readiness cache refreshed', {
        reason,
        ok: readiness.ok,
        provider: readiness.provider,
        auth: readiness.auth,
      });
      if (current) {
        const ready = readiness.ok || canPrewarmWithoutLocalReadiness();
        for (const listener of voiceInputReadinessListeners) {
          try {
            listener(ready);
          } catch (error) {
            log.warn('voice input readiness listener failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      return readiness;
    })
    .finally(() => {
      if (generation === readinessGeneration) readinessRefreshPromise = null;
    });
  return readinessRefreshPromise;
}

export function onVoiceInputReadinessChanged(listener: (ready: boolean) => void): () => void {
  voiceInputReadinessListeners.add(listener);
  return () => { voiceInputReadinessListeners.delete(listener); };
}

function canPrewarmWithoutLocalReadiness(): boolean {
  return getAppCapabilities().canUseCindyAccountServices || getPersistedAppSessionMode() === 'cloud';
}

export async function canGlobalVoiceInputOverlayStartDictation(): Promise<boolean> {
  if (canPrewarmWithoutLocalReadiness()) return true;
  try {
    const readiness = await refreshVoiceInputReadinessCache('global-overlay-prewarm');
    return readiness.ok && readiness === cachedVoiceInputReadiness;
  } catch (error) {
    log.debug('global overlay readiness check failed; keeping prewarm', {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

function invalidateVoiceInputReadiness(): void {
  readinessGeneration += 1;
  cachedVoiceInputReadiness = null;
  cachedVoiceInputReadinessOwner = undefined;
  readinessRefreshPromise = null;
}

function resetVoiceInputModelSelectionCaches(
  reason: string,
  selection: ReturnType<typeof getVoiceInputModelSelection>,
): void {
  invalidateVoiceInputReadiness();
  inFlightPrewarm = null;
  inFlightPrewarmKey = '';
  lastPrewarmKey = '';
  lastPrewarmAt = 0;
  discardManagedVoiceInputPressPrewarm(`model_selection:${reason}`);
  log.info('voice input model selection changed', {
    reason,
    path: selection.configPath,
    asrProvider: selection.asrProvider,
    refinerProvider: selection.refinerProvider,
    refinerModel: selection.refinerModel,
  });
}

function markVoiceInputModelSelectionApplied(
  reason: string,
  selection: VoiceInputModelSelection,
): void {
  lastModelSelectionSignature = voiceInputModelSelectionSignature(selection);
  resetVoiceInputModelSelectionCaches(reason, selection);
}

function voiceInputModelSelectionPatchFromIpc(payload: unknown): VoiceInputModelSelectionPatch {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throwIpcError('INVALID_PARAMS', 'model selection patch must be an object');
  }
  const source = payload as Record<string, unknown>;
  const patch: VoiceInputModelSelectionPatch = {};
  if (Object.prototype.hasOwnProperty.call(source, 'serviceMode')) {
    patch.serviceMode = resolveServiceModeFromIpc(source.serviceMode);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'asrProvider')) {
    patch.asrProvider = resolveAsrProviderFromIpc(source.asrProvider);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'customAsr')) {
    if (source.customAsr === null || source.customAsr === undefined) {
      patch.customAsr = null;
    } else {
      const validated = validateVoiceInputCustomAsrConfig(source.customAsr);
      if (!validated.ok) throwIpcError('INVALID_PARAMS', validated.error);
      patch.customAsr = validated.value;
    }
  }
  if (Object.prototype.hasOwnProperty.call(source, 'refinerProvider')) {
    patch.refinerProvider = resolveRefinerProviderFromIpc(source.refinerProvider);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'refinerModel')) {
    patch.refinerModel = normalizeRefinerModelFromIpc(source.refinerModel);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'refinerProviderChain')) {
    patch.refinerProviderChain = resolveRefinerProviderChainFromIpc(source.refinerProviderChain);
  }
  return patch;
}

function customAsrSecretUpdateFromIpc(payload: unknown): CustomAsrSecretUpdate {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { action: 'none' };
  const source = payload as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(source, 'customAsrApiKey')) return { action: 'none' };
  if (source.customAsrApiKey === null) return { action: 'clear' };
  if (typeof source.customAsrApiKey !== 'string') {
    throwIpcError('INVALID_PARAMS', 'customAsrApiKey must be a string or null');
  }
  const value = source.customAsrApiKey.trim();
  if (!value || value.length > MAX_CUSTOM_ASR_API_KEY_CHARS) {
    throwIpcError('INVALID_PARAMS', 'customAsrApiKey must contain 1 to 8192 characters');
  }
  return { action: 'set', value };
}

function assertCustomAsrCredentialScope(
  currentSelection: VoiceInputModelSelection,
  patch: VoiceInputModelSelectionPatch,
  secretUpdate: CustomAsrSecretUpdate,
): void {
  const hasCustomAsrPatch = Object.prototype.hasOwnProperty.call(patch, 'customAsr');
  const nextCustomAsr = hasCustomAsrPatch ? patch.customAsr : currentSelection.customAsr;
  if (!nextCustomAsr) return;
  if (nextCustomAsr.providerId) {
    if (secretUpdate.action === 'set') {
      throwIpcError(
        'INVALID_PARAMS',
        'customAsrApiKey must not be saved when reusing a configured model provider',
      );
    }
    return;
  }
  if (!hasCustomAsrPatch || secretUpdate.action !== 'none') return;
  if (!getProviderSecretStore().has('voice-asr')) return;

  if (!canReuseVoiceInputCustomAsrCredential(
    currentSelection.customAsr?.providerId ? undefined : currentSelection.customAsr?.websocketUrl,
    nextCustomAsr.websocketUrl,
  )) {
    throwIpcError(
      'INVALID_PARAMS',
      'customAsrApiKey must be set or cleared when the custom ASR endpoint origin changes',
    );
  }
}

function resolveRefinerProviderChainFromIpc(value: unknown): VoiceInputRefinerProviderKind[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'refinerProviderChain must be an array of provider ids');
  }
  const resolved: VoiceInputRefinerProviderKind[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throwIpcError('INVALID_PARAMS', 'refinerProviderChain entries must be strings');
    }
    const normalized = entry.trim();
    if (!normalized) continue;
    const kind = resolveVoiceInputRefinerProviderKindAlias(normalized);
    if (!kind) throwIpcError('INVALID_PARAMS', `unknown voice input refiner provider: ${normalized}`);
    if (!resolved.includes(kind)) resolved.push(kind);
  }
  return resolved.length > 0 ? resolved : null;
}

function resolveServiceModeFromIpc(value: unknown): VoiceInputServiceMode | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'serviceMode must be a string');
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'cindy' || normalized === 'byok') return normalized;
  throwIpcError('INVALID_PARAMS', `unknown voice input service mode: ${normalized}`);
}

function resolveAsrProviderFromIpc(value: unknown): VoiceInputProviderKind | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'asrProvider must be a string');
  const normalized = value.trim();
  if (!normalized) return null;
  const resolved = resolveVoiceInputProviderKindAlias(normalized);
  if (!resolved) throwIpcError('INVALID_PARAMS', `unknown voice input ASR provider: ${normalized}`);
  return resolved;
}

function resolveRefinerProviderFromIpc(value: unknown): VoiceInputRefinerProviderKind | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'refinerProvider must be a string');
  const normalized = value.trim();
  if (!normalized) return null;
  const resolved = resolveVoiceInputRefinerProviderKindAlias(normalized);
  if (!resolved) throwIpcError('INVALID_PARAMS', `unknown voice input refiner provider: ${normalized}`);
  return resolved;
}

function normalizeRefinerModelFromIpc(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'refinerModel must be a string');
  const normalized = value.trim();
  return normalized ? normalized : null;
}

async function buildVoiceInputModelSelectionIpcResult(
  reason: string,
): Promise<VoiceInputModelSelectionIpcResult> {
  const configuredSelection = readActiveVoiceInputModelSelection(`model-selection:${reason}`);
  const effectiveServiceMode = effectiveVoiceInputServiceMode(
    configuredSelection.serviceMode,
    getAppCapabilities().canUseCindyAccountServices,
  );
  const selection = effectiveServiceMode === configuredSelection.serviceMode
    ? configuredSelection
    : { ...configuredSelection, serviceMode: effectiveServiceMode };
  const readiness = await refreshVoiceInputReadinessCache(`model-selection:${reason}`);
  return {
    selection,
    defaultAsrProvider: DEFAULT_VOICE_INPUT_PROVIDER_KIND,
    asrProfiles: getVoiceInputAsrProfiles().filter((profile) => profile.mode !== 'local-offline').map((profile) => ({
      id: profile.id as VoiceInputProviderKind,
      model: profile.model,
      displayName: profile.displayName,
      source: profile.source,
      mode: profile.mode,
      auth: profile.auth,
      ...(profile.pricing ? { pricing: profile.pricing } : {}),
    })),
    refinerProfiles: getVoiceInputRefinerProfiles().map((profile) => ({
      id: profile.id as VoiceInputRefinerProviderKind,
      model: profile.model,
      transport: profile.transport,
      auth: profile.auth,
    })),
    readiness,
    customAsrApiKeyConfigured: getProviderSecretStore().has('voice-asr'),
    customAsrReusableProviders: readCustomAsrReusableProviders(),
  };
}

function createCustomHttpBatchAsrProvider(
  resolved: ReturnType<typeof resolveActiveCustomHttpBatchConnection>,
  model: string,
  sourceLanguage?: string,
  recognitionHints?: AsrRecognitionHints,
): OpenAiCompatibleTranscriptionProvider {
  if (!resolved.ok) throw new Error(resolved.error);
  return new OpenAiCompatibleTranscriptionProvider({
    endpointUrl: resolved.endpointUrl,
    apiKey: resolved.apiKey,
    allowUnauthenticated: resolved.allowUnauthenticated,
    readGatewayUrl: resolved.source === 'standalone' ? claudeUpstreamEndpoint : undefined,
    model,
    sourceLanguage,
    recognitionHints,
    missingCredentialMessage: resolved.source === 'provider'
      ? 'API key is required for the selected model provider.'
      : 'API key is required for custom HTTP batch ASR.',
  });
}

async function createVoiceInputProvider(
  provider: VoiceInputProviderKind,
  sourceLanguage: string | undefined,
  voiceContext?: CindyVoiceRunContext,
): Promise<AsrProvider> {
  const profile = getVoiceInputAsrProfile(provider);
  if (profile.mode === 'local-offline') {
    const localAsr = getLocalAsrService();
    if (!localAsr.isReady()) throw new Error(profile.missingCredentialMessage);
    return new LocalSherpaAsrProvider({
      engine: localAsr.getEngine(),
      language: sourceLanguage,
    });
  }
  if (voiceContext && !isManagedVoiceAsrProfile(profile)) {
    throw new Error(CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE);
  }

  if (provider === 'custom-realtime-asr') {
    if (!isVoiceInputByokMode()) {
      throw new Error(CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE);
    }
    const customAsr = readActiveVoiceInputModelSelection('custom-asr-create').customAsr;
    if (!customAsr) throw new Error(profile.missingCredentialMessage);
    const recognitionHints = readCurrentAsrRecognitionHints();
    if (isCustomHttpBatchAsrProtocol(customAsr.protocol)) {
      return createCustomHttpBatchAsrProvider(
        resolveActiveCustomHttpBatchConnection(customAsr),
        customAsr.model,
        sourceLanguage,
        recognitionHints,
      );
    }
    if (!getProviderSecretStore().has('voice-asr')) throw new Error(profile.missingCredentialMessage);
    return new RealtimeAsrWebSocketProvider(buildCustomRealtimeAsrProviderOptions(
      customAsr,
      sourceLanguage,
      recognitionHints,
    ));
  }
  const recognitionHints = readCurrentAsrRecognitionHints();
  if (profile.mode === 'realtime-websocket') {
    const realtimeConfig = profile.realtime;
    if (!realtimeConfig) throw new Error(`Voice input provider ${provider} is missing realtime config.`);
    if (profile.auth === 'codex') {
      return new RealtimeAsrWebSocketProvider(buildRealtimeAsrProviderOptions(
        profile,
        sourceLanguage,
        () => desktopCodexAuthAdapter.getAccessToken(),
        undefined,
        undefined,
        undefined,
        recognitionHints,
      ));
    }
    if (realtimeConfig.endpointPath) {
      if (voiceContext) {
        return new RealtimeAsrWebSocketProvider(buildRealtimeAsrProviderOptions(
          profile,
          sourceLanguage,
          () => Promise.resolve(null),
          undefined,
          () => voiceContext.createAsrConnection(provider),
          getVoiceApiWebSocketOriginHint(),
          recognitionHints,
        ));
      }
      if (!isVoiceInputByokMode()) {
        throw new Error(CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE);
      }
      const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
      if (!proxyApiKey || !proxyBaseUrl) throw new Error(profile.missingCredentialMessage);
      return new RealtimeAsrWebSocketProvider({
        ...buildRealtimeAsrProviderOptions(
          profile,
          sourceLanguage,
          () => Promise.resolve(proxyApiKey),
          proxyBaseUrl,
          undefined,
          undefined,
          recognitionHints,
        ),
        onAuthorizationRejected: reportCindyGatewayKeyRejected,
      });
    }
    throw new Error(`Unsupported realtime ASR provider ${provider}.`);
  }

  if (profile.mode === 'provider-native-websocket') {
    const nativeConfig = profile.nativeWebSocket;
    if (!nativeConfig) throw new Error(`Voice input provider ${provider} is missing native WebSocket config.`);
    if (nativeConfig.protocolProfile === 'volcengine-sauc-duration') {
      if (voiceContext) {
        return new VolcengineSaucAsrProvider({
          connectionProvider: () => voiceContext.createAsrConnection(provider),
          proxyHintUrl: getVoiceApiWebSocketOriginHint(),
          resourceId: nativeConfig.resourceId,
          pcmSampleRate: nativeConfig.pcmSampleRate,
          sourceLanguage,
          recognitionHints,
          missingCredentialMessage: profile.missingCredentialMessage,
          errorFallbackMessage: profile.errorFallbackMessage,
        });
      }
      if (!isVoiceInputByokMode()) {
        throw new Error(CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE);
      }
      const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
      if (!proxyApiKey || !proxyBaseUrl) throw new Error(profile.missingCredentialMessage);
      return new VolcengineSaucAsrProvider({
        proxyApiKey,
        baseUrl: proxyBaseUrl,
        endpointPath: nativeConfig.endpointPath,
        resourceId: nativeConfig.resourceId,
        pcmSampleRate: nativeConfig.pcmSampleRate,
        sourceLanguage,
        recognitionHints,
        missingCredentialMessage: profile.missingCredentialMessage,
        errorFallbackMessage: profile.errorFallbackMessage,
        onAuthorizationRejected: reportCindyGatewayKeyRejected,
      });
    }
    throw new Error(`Unsupported native ASR protocol ${nativeConfig.protocolProfile}.`);
  }

  if (profile.mode === 'batch-http') {
    if (!isVoiceInputByokMode()) {
      throw new Error(CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE);
    }
    const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
    if (!proxyApiKey || !proxyBaseUrl) throw new Error(profile.missingCredentialMessage);
    return new LiteLlmTranscriptionProvider({
      proxyApiKey,
      baseUrl: proxyBaseUrl,
      model: profile.model,
      sourceLanguage,
      recognitionHints,
    });
  }

  if (profile.mode === 'elevenlabs-realtime') {
    if (!isVoiceInputByokMode()) {
      throw new Error(CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE);
    }
    const directApiKey = readElevenLabsApiKey();
    if (!directApiKey) throw new Error(profile.missingCredentialMessage);
    return new ElevenLabsScribeProvider({
      model: profile.model,
      apiKey: directApiKey,
      baseUrl: readElevenLabsBaseUrl(),
      sourceLanguage,
      recognitionHints,
    });
  }

  throw new Error(`Unsupported voice input ASR provider ${provider}.`);
}

export async function transcribeVoiceInputAudioFile(
  input: VoiceInputAudioFileTranscriptionInput,
): Promise<VoiceInputAudioFileTranscriptionResult> {
  const provider: VoiceInputProviderKind = 'litellm-batch';
  const profile = getVoiceInputAsrProfile(provider);
  if (isAsrProfileRouteDisabled(profile)) {
    throw new Error('voice transcription route disabled in settings');
  }
  const { proxyApiKey, proxyBaseUrl } = readLiteLlmProxyConfig();
  if (!proxyApiKey || !proxyBaseUrl) throw new Error(profile.missingCredentialMessage);
  const text = await transcribeLiteLlmAudioFile({
    proxyApiKey,
    baseUrl: proxyBaseUrl,
    model: profile.model,
    sourceLanguage: input.sourceLanguage,
    recognitionHints: readCurrentAsrRecognitionHints(),
    bytes: input.bytes,
    mimeType: input.mimeType,
    fileName: input.fileName,
  });
  return {
    text,
    provider,
    model: profile.model,
  };
}

export function registerVoiceInputIpc(): void {
  registerVoiceInputDataStoreIpc(isGlobalVoiceInputOverlaySender);
  registerVoiceSpeakerFilterIpc();
  registerVoiceLocalAsrIpc(() => {
    invalidateVoiceInputReadiness();
    void refreshVoiceInputReadinessCache('local-asr-model-changed');
  });
  registerWakeWordIpc({ getSettings: () => voiceInputDataStore.getSettings() });
  voiceInputDataStore.onSettingsUpdated((before, after) => {
    getWakeWordService().applySettings(after);
    if (
      before.offlineAsrEnabled === after.offlineAsrEnabled
      && before.offlineAsrAlwaysLocal === after.offlineAsrAlwaysLocal
    ) return;
    if (!after.offlineAsrEnabled) {
      getLocalAsrService().cancelDownload();
      getLocalAsrService().releaseEngine('offline_disabled');
    }
    discardManagedVoiceInputPressPrewarm('offline_asr_settings_changed');
    invalidateVoiceInputReadiness();
    void refreshVoiceInputReadinessCache('offline-asr-settings-changed');
  });
  voiceConversationDictation =
    registerVoiceConversationIpc({
      getSettings: () => voiceInputDataStore.getSettings(),
      createAudioGate: (onFiltered) => getSpeakerFilterService().createGate(voiceInputDataStore.getSettings(), onFiltered),
      updateSettings: patch => voiceInputDataStore.updateSettings(patch),
      hasDictation: hasActiveDictationActivity,
    createProvider: async () => {
      const owner = activeOwnerScopeKey();
      const snapshot = getEffectiveAuxiliaryModelChainSnapshot();
      assertVoiceInputOwnerScopeCurrent(owner, snapshot);
      const language = resolveAsrLanguageHint(voiceInputDataStore.getSettings().language);
      const managed = !isVoiceInputByokMode();
      const chain = (await resolveStartableAsrChain()).filter(
        (kind) => (
          getVoiceInputAsrProfile(kind).mode !== 'batch-http'
          && !(kind === 'custom-realtime-asr' && isActiveCustomHttpBatchAsr())
        ),
      );
      assertVoiceInputOwnerScopeCurrent(owner, snapshot);
      if (!chain.length || (managed && !isCindyVoiceServiceReady())) throw new Error('ASR unavailable');
      const context = managed ? new CindyVoiceRunContext(language, undefined) : undefined;
      return new FallbackAsrProvider(chain.map((kind) => ({
        kind,
        create: () => {
          assertVoiceInputOwnerScopeCurrent(owner, snapshot);
          if (!context && isAsrProfileRouteDisabled(getVoiceInputAsrProfile(kind))) throw new Error('ASR disabled');
          return createVoiceInputProvider(kind, language, context);
        },
      })), { hedgeDelayMs: context ? null : undefined, sharedAccountRateLimit: Boolean(context) });
    },
  }) ?? null;
  if (!appRestoreRegistered) {
    appRestoreRegistered = true;
    app.once('before-quit', () => {
      discardManagedVoiceInputPressPrewarm('app_quit');
      shutdownMacOnDeviceSpeechHelper();
      void systemAudioMuteGuard.restoreAll().catch(() => undefined);
    });
    app.on('browser-window-focus', () => {
      refreshMicrophonePermissionCache();
    });
  }
  const modelSelection = readActiveVoiceInputModelSelection('register');
  log.info('voice input model selection active', {
    path: getVoiceInputModelSelectionConfigPath(),
    asrProvider: modelSelection.asrProvider,
    refinerProvider: modelSelection.refinerProvider,
    refinerModel: modelSelection.refinerModel,
  });
  refreshMicrophonePermissionCache();
  void refreshVoiceInputInputMonitoringPermissionSnapshot().catch((error) => {
    log.debug('input monitoring permission warmup failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  void refreshVoiceInputReadinessCache('register');
  if (process.platform === 'darwin') {
    const initialLocaleContext = resolveDesktopSpeechLocaleContext(
      voiceInputDataStore.getSettings().language,
    );
    warmMacOnDeviceSpeechHelper(initialLocaleContext.locale);
  }

  ipcMain.handle(
    'voice-input:prewarm',
    async (_event, payload?: { sourceLanguage?: string; refinementEnabled?: boolean }): Promise<{ ok: true }> => {
      void refreshVoiceInputReadinessCache('prewarm');
      void prewarmVoiceInputProvider(payload);
      return { ok: true };
    },
  );

  ipcMain.handle(
    'voice-input:press-prewarm',
    async (event, payload?: { sourceLanguage?: string; refinementEnabled?: boolean }): Promise<{ ok: true }> => {
      assertTrustedAppRendererEvent(event);
      void prewarmVoiceInputProvider({
        sourceLanguage: typeof payload?.sourceLanguage === 'string' ? payload.sourceLanguage : undefined,
        refinementEnabled: typeof payload?.refinementEnabled === 'boolean' ? payload.refinementEnabled : undefined,
        pressTriggered: true,
      });
      return { ok: true };
    },
  );

  ipcMain.handle(
    'voice-input:discard-press-prewarm',
    async (event): Promise<{ ok: true }> => {
      assertTrustedAppRendererEvent(event);
      discardManagedVoiceInputPressPrewarm('renderer_discarded');
      return { ok: true };
    },
  );

  registerMicrophonePermissionIpc(getCachedMicrophonePermission);

  ipcMain.handle('voice-input:set-renderer-microphone-permission-verified', async (_event, verified: boolean) => {
    rendererVerifiedMicrophonePermission = verified;
    refreshMicrophonePermissionCache();
    return { ok: true };
  });

  ipcMain.on('voice-input:get-system-permissions-cached', (event) => {
    event.returnValue = getVoiceInputSystemPermissions();
  });

  ipcMain.on('voice-input:get-readiness-cached', (event) => {
    event.returnValue = cachedVoiceInputReadiness;
  });

  ipcMain.handle('voice-input:benchmark-fixture-audio', async (): Promise<BenchmarkFixtureAudioResult> => {
    try {
      return await readBenchmarkFixtureAudio();
    } catch (error) {
      log.warn('benchmark fixture audio read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false };
    }
  });

  ipcMain.handle('voice-input:request-microphone-permission', async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    const cached = refreshMicrophonePermissionCache();
    if (cached.ok) return { ok: true };
    if (process.platform !== 'darwin') return { ok: false, error: cached.error };
    const granted = await systemPreferences.askForMediaAccess('microphone');
    const next = refreshMicrophonePermissionCache();
    if (granted && next.ok) return { ok: true };
    return { ok: false, error: next.ok ? 'Microphone permission is required for voice input.' : next.error };
  });

  ipcMain.handle('voice-input:get-system-permissions', async (): Promise<VoiceInputSystemPermissions> => {
    return refreshVoiceInputSystemPermissions();
  });

  ipcMain.handle('voice-input:open-microphone-settings', async (): Promise<VoiceInputActionResult> => {
    const settingsUrl = getMicrophoneSettingsUrl(process.platform);
    if (!settingsUrl) {
      return { ok: false, error: 'Microphone settings are only available on macOS and Windows.' };
    }
    try {
      await shell.openExternal(settingsUrl);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('voice-input:get-readiness', async (event): Promise<VoiceInputReadiness> => {
    if (
      !(isGlobalVoiceInputOverlaySender(event.sender) && isTrustedTopLevelCindyRendererEvent(event))
    ) {
      assertTrustedAppRendererEvent(event);
    }
    return refreshVoiceInputReadinessCache('ipc');
  });

  ipcMain.handle('voice-input:set-dictation-capture', (event, payload: unknown) => {
    if (isGlobalVoiceInputOverlaySender(event.sender)) {
      if (!isTrustedTopLevelCindyRendererEvent(event)) {
        throwIpcError('PERMISSION_DENIED', 'Dictation requires the trusted voice overlay');
      }
    } else {
      assertTrustedAppRendererEvent(event);
    }
    const data = requireObject(payload);
    const captureId = requireBoundedString(data.captureId, 'captureId', 128);
    const active = requireBoolean(data.active, 'active');
    setDictationCapture(event.sender, captureId, active);
  });

  ipcMain.handle('voice-input:get-overlay-start-checks', (event) => {
    if (!isGlobalVoiceInputOverlaySender(event.sender) || !isTrustedTopLevelCindyRendererEvent(event)) {
      throwIpcError('PERMISSION_DENIED', 'Global dictation checks require the trusted voice overlay');
    }
    return {
      accessibility: getVoiceInputAccessibilityPermissionSnapshot(),
      readiness: !isAppSessionBoundaryPending() && cachedVoiceInputReadinessOwner === activeOwnerScopeKey()
        ? cachedVoiceInputReadiness
        : null,
    };
  });

  ipcMain.handle(
    VOICE_INPUT_TEST_CONNECTION_CHANNEL,
    async (event): Promise<VoiceInputConnectionTestResult> => {
      assertTrustedAppRendererEvent(event);
      const selection = readActiveVoiceInputModelSelection('connection-test');
      const provider = selection.asrProvider;
      const profile = getVoiceInputAsrProfile(provider);
      const providerModel = provider === 'custom-realtime-asr'
        ? selection.customAsr?.model ?? profile.model
        : profile.model;

      if (
        !isVoiceInputByokMode()
        || profile.mode === 'batch-http'
        || provider === 'openai-realtime-whisper'
      ) {
        return {
          ok: false,
          provider,
          providerModel,
          reason: 'unsupported-provider',
        };
      }

      const customHttpConnection = isActiveCustomHttpBatchAsr(selection)
        ? resolveActiveCustomHttpBatchConnection(selection.customAsr)
        : null;
      return runSerializedVoiceInputConnectionTest({
        provider,
        providerModel,
        configurationKey: voiceInputConnectionTestConfigurationKey(selection, customHttpConnection),
        apiKey: customHttpConnection?.ok ? customHttpConnection.apiKey : undefined,
        createProvider: async () => {
          invalidatePrewarmedRealtimeAsrWebSocketSession();
          if (customHttpConnection) {
            return createCustomHttpBatchAsrProvider(
              customHttpConnection, providerModel, undefined, readCurrentAsrRecognitionHints(),
            );
          }
          return createVoiceInputProvider(provider, undefined);
        },
        probe: customHttpConnection
          ? async (asrProvider) => {
            if (asrProvider instanceof OpenAiCompatibleTranscriptionProvider) {
              await asrProvider.probeConnection();
            }
          }
          : undefined,
        onError: (error) => {
          log.warn('voice input connection test failed', {
            provider,
            errorType: error instanceof Error ? error.name : typeof error,
          });
        },
      });
    },
  );

  ipcMain.handle('voice-input:model-selection:get', async (event): Promise<VoiceInputModelSelectionIpcResult> => {
    assertTrustedAppRendererEvent(event);
    return buildVoiceInputModelSelectionIpcResult('get');
  });

  ipcMain.handle(
    'voice-input:model-selection:set',
    async (event, payload: unknown): Promise<VoiceInputModelSelectionIpcResult> => {
      assertTrustedAppRendererEvent(event);
      const patch = voiceInputModelSelectionPatchFromIpc(payload);
      const customAsrSecretUpdate = customAsrSecretUpdateFromIpc(payload);
      const currentSelection = readActiveVoiceInputModelSelection('ipc-set-before-write');
      assertCustomAsrCredentialScope(currentSelection, patch, customAsrSecretUpdate);
      let selection: VoiceInputModelSelection;
      try {
        selection = persistVoiceInputSelectionWithCustomAsrSecret(
          () => setVoiceInputModelSelection(patch),
          getProviderSecretStore(),
          customAsrSecretUpdate,
        );
      } catch (error) {
        log.warn('voice input model selection write failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError('INTERNAL', 'Failed to save voice input model selection.');
      }
      if (customAsrSecretUpdate.action !== 'none') {
        customAsrCredentialRevision += 1;
        invalidatePrewarmedRealtimeAsrWebSocketSession();
      }
      markVoiceInputModelSelectionApplied('ipc-set', selection);
      const result = await buildVoiceInputModelSelectionIpcResult('set');
      void prewarmVoiceInputProvider();
      return result;
    },
  );

  ipcMain.handle('voice-input:model-selection:reload', async (event): Promise<VoiceInputModelSelectionIpcResult> => {
    assertTrustedAppRendererEvent(event);
    const selection = reloadVoiceInputModelSelection();
    markVoiceInputModelSelectionApplied('ipc-reload', selection);
    const result = await buildVoiceInputModelSelectionIpcResult('reload');
    void prewarmVoiceInputProvider();
    return result;
  });

  ipcMain.handle(
    'voice-input:dictionary-learning:advise',
    async (event, payload: DictationDictionaryAdviceInput | undefined): Promise<DictionaryAdviceIpcResult> => {
      return adviseAndRecordVoiceInputDictionaryLearning(payload, {
        senderId: event.sender.id,
        fromOverlaySender: isGlobalVoiceInputOverlaySender(event.sender),
      });
    },
  );

  ipcMain.handle('voice-input:mute-system-audio', async (event, payload?: { recordingId?: string }): Promise<VoiceInputActionResult> => {
    if (hasVoiceConversationLease() && !(await ensureVoiceConversationSuspendedForDictation())) {
      return { ok: false, error: VOICE_CONVERSATION_ACTIVE_MESSAGE };
    }
    pendingDictationStarts++;
    syncWakeWordDictationPause();
    try {
      if (event.sender.isDestroyed()) throw new Error('Voice input window was closed.');
      registerVoiceInputWebContentsDestroyedCleanup(event.sender);
      await systemAudioMuteGuard.mute(audioOwner(event.sender.id, payload?.recordingId, true));
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!hasWindowsMuteDiagnostic(error)) log.warn('system audio mute failed', { error: message });
      await restoreSystemAudioForSender(event.sender.id, payload?.recordingId);
      return { ok: false, error: message };
    } finally {
      pendingDictationStarts--;
      maybeResumeVoiceConversationAfterDictation();
    }
  });

  ipcMain.handle('voice-input:restore-system-audio', async (event, payload?: { recordingId?: string }): Promise<VoiceInputActionResult> => {
    try {
      await releaseSystemAudioForSender(event.sender.id, payload?.recordingId);
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!hasWindowsMuteDiagnostic(error)) log.warn('system audio restore failed', { error: message });
      return { ok: false, error: message };
    } finally {
      maybeResumeVoiceConversationAfterDictation();
    }
  });

  const startVoiceInput = async (
    event: Electron.IpcMainInvokeEvent,
    payload: StartPayload | undefined,
    ownerScopeKey: ReturnType<typeof activeOwnerScopeKey>,
    auxiliaryChainSnapshot: ReturnType<typeof getEffectiveAuxiliaryModelChainSnapshot>,
  ): Promise<StartResult> => {
    const isStartCurrent = () => !event.sender.isDestroyed()
      && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScopeKey;
    const invalidStart = { ok: false as const, error: 'Voice input window or account changed before startup.' };
    if (!isStartCurrent()) return invalidStart;
    if (payload?.recordingId !== undefined) audioOwner(event.sender.id, payload.recordingId);
    const isInlineSender = !isGlobalVoiceInputOverlaySender(event.sender);
    const existing = activeByWebContentsId.get(event.sender.id);
    if (existing) {
      await existing.controller.cancel();
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      activeByWebContentsId.delete(event.sender.id);
      await disposeVoiceInputProvider(existing.provider, 'replaced_existing_run', {
        sourceLanguage: existing.sourceLanguage,
        refinementEnabled: existing.refinementEnabled,
      });
    }
    if (!isStartCurrent()) return invalidStart;
    if (isInlineSender) {
      registerActiveInlineVoiceInputWebContents(event.sender);
    }

    const initialOfflineMode = resolveOfflineVoiceInputMode();
    const readiness = await refreshVoiceInputReadinessCache('start');
    if (!isStartCurrent()) {
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      return invalidStart;
    }
    if (!readiness.ok) {
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      return {
        ok: false,
        error: readiness.error ?? 'Voice input provider is not ready.',
        authErrorReason: readiness.auth === 'codex' ? readiness.authErrorReason : undefined,
      };
    }
    const modeAfterReadiness = resolveOfflineVoiceInputMode();
    if (modeAfterReadiness === 'blocked') {
      discardManagedVoiceInputPressPrewarm('offline_asr_mode_changed_during_start');
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      return { ok: false, error: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE };
    }
    const useCindyVoiceService = !isVoiceInputByokMode();
    const offlineMode = initialOfflineMode === 'always' || modeAfterReadiness === 'always'
      ? 'always'
      : modeAfterReadiness;
    const alwaysLocal = offlineMode === 'always';
    const shouldRefine = payload?.refinementEnabled !== false && !(alwaysLocal && useCindyVoiceService);
    const [
      {
        refinerChainProfiles,
        refinerReadinessList,
        readyRefinerProfiles,
      },
      startableAsrChain,
    ] = await Promise.all([
      shouldRefine
        ? resolveVoiceInputRefinerChainForRuntime(useCindyVoiceService)
        : Promise.resolve({ refinerChainProfiles: [], refinerReadinessList: [], readyRefinerProfiles: [] }),
      alwaysLocal ? Promise.resolve([]) : resolveStartableAsrChain(),
    ]);
    if (!isStartCurrent()) {
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      return invalidStart;
    }
    const modeAfterProviders = resolveOfflineVoiceInputMode();
    if (modeAfterProviders === 'blocked') {
      discardManagedVoiceInputPressPrewarm('offline_asr_mode_changed_during_provider_resolution');
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      return { ok: false, error: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE };
    }
    if (modeAfterProviders === 'always' && offlineMode !== 'always') {
      discardManagedVoiceInputPressPrewarm('offline_asr_mode_changed_during_provider_resolution');
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      return { ok: false, error: 'Voice input mode changed while starting.' };
    }
    const primaryRefinerProfile = refinerChainProfiles[0] ?? null;
    const primaryRefinerReadiness = refinerReadinessList[0] ?? null;
    const canRefine = readyRefinerProfiles.length > 0;
    if (shouldRefine && primaryRefinerProfile && !canRefine) {
      log.warn('voice input refinement unavailable, continuing with raw ASR text', {
        refinerProvider: primaryRefinerProfile.id,
        refinerModel: primaryRefinerProfile.model,
        refinerChain: refinerChainProfiles.map((profile) => profile.id),
        error: primaryRefinerReadiness?.error,
        authErrorReason: primaryRefinerReadiness?.authErrorReason,
      });
    }
    const refinerAuthErrorReason = shouldRefine && primaryRefinerProfile && !canRefine && primaryRefinerReadiness?.auth === 'codex'
      ? primaryRefinerReadiness.authErrorReason
      : undefined;

    const asrLanguageHint = resolveAsrLanguageHint(payload?.sourceLanguage);
    const refineSourceLanguage = resolveRefineSourceLanguage(payload?.sourceLanguage);
    const localeContext = resolveDesktopSpeechLocaleContext(
      payload?.sourceLanguage ?? voiceInputDataStore.getSettings().language,
    );
    const refinementContext = normalizeRefinementContext(payload?.refinementContext, refineSourceLanguage);
    if (shouldRefine) {
      beginOverlayContextInjection(payload?.refinementContext, event.sender, refinementContext);
    }
    const effectiveRefinerProfile = readyRefinerProfiles[0] ?? null;
    const localHybridAsr = !alwaysLocal && startableAsrChain.length > 0
      ? createDesktopHybridLocalAsrProvider({
          offlineMode,
          sourceLanguage: asrLanguageHint,
          appLanguage: localeContext.appLanguage,
          deviceLanguageTag: localeContext.deviceLanguageTag,
          recentTexts: localeContext.recentTexts,
          createSherpaProvider: createDesktopHybridSherpaProvider,
        })
      : null;
    const asrChain: VoiceInputProviderKind[] = offlineMode === 'off' || localHybridAsr !== null
      ? startableAsrChain
      : [...startableAsrChain, LOCAL_ASR_PROVIDER_KIND];
    if (asrChain.length === 0) {
      await localHybridAsr?.provider.dispose?.().catch(() => undefined);
      discardManagedVoiceInputPressPrewarm('no_asr_provider');
      log.warn(useCindyVoiceService
        ? 'no managed ASR provider is available'
        : 'no credential-ready BYOK ASR provider is available');
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      return {
        ok: false,
        error: useCindyVoiceService ? CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE : (readiness.error ?? CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE),
      };
    }
    const claimedPrewarm = useCindyVoiceService && !alwaysLocal && isCindyVoiceServiceReady()
      ? claimManagedVoiceInputPressPrewarm({
          ownerScopeKey,
          asrLanguageHint,
          canRefine,
          asrChainKey: asrChain.join(','),
        })
      : (discardManagedVoiceInputPressPrewarm('byok_or_unready'), null);
    const voiceContext = claimedPrewarm?.voiceContext
      ?? (useCindyVoiceService && !alwaysLocal && isCindyVoiceServiceReady()
        ? new CindyVoiceRunContext(
            asrLanguageHint,
            canRefine ? CINDY_MANAGED_REFINER_PROVIDER : undefined,
          )
        : undefined);
    let cloudProvider: FallbackAsrProvider | ClaimedPrewarmAsrProvider;
    if (claimedPrewarm) {
      cloudProvider = claimedPrewarm.provider;
    } else {
      try {
        cloudProvider = new FallbackAsrProvider(asrChain.map((kind) => ({
          kind,
          lastResort: kind === LOCAL_ASR_PROVIDER_KIND,
          create: () => {
            if (!isStartCurrent()) throw new Error(invalidStart.error);
            if (!voiceContext && isAsrProfileRouteDisabled(getVoiceInputAsrProfile(kind))) {
              throw new Error('voice ASR provider disabled in settings');
            }
            return createVoiceInputProvider(kind, asrLanguageHint, voiceContext);
          },
        })), {
          hedgeDelayMs: voiceContext ? null : undefined,
          sharedAccountRateLimit: Boolean(voiceContext),
        });
      } catch (error) {
        await localHybridAsr?.provider.dispose?.().catch(() => undefined);
        const message = error instanceof Error ? error.message : String(error);
        log.warn('provider create failed', { error: message });
        unregisterActiveInlineVoiceInputWebContents(event.sender.id);
        return { ok: false, error: message };
      }
    }
    let runId = '';
    const admission = { cancelled: false };
    let startedSuccessfully = false;
    let managedRefinerWarmed = false;
    const emit = (message: VoiceInputRendererEvent): void => {
      if (event.sender.isDestroyed() || admission.cancelled) return;
      event.sender.send('voice-input:event', message);
    };
    let refiner: DictationRefiner | undefined;
    let managedRefinerCacheScope: string | undefined;
    const maybeWarmManagedRefiner = (): void => {
      if (managedRefinerWarmed || !startedSuccessfully || admission.cancelled) return;
      if (!voiceContext || !refiner || !managedRefinerCacheScope) return;
      if (hybridAsr) {
        const status = hybridAsr.getStatus();
        if (!status.cloudReady || status.cloudFailed) return;
      }
      managedRefinerWarmed = true;
      warmManagedRefinerPromptCache(voiceContext, refiner, managedRefinerCacheScope);
    };
    const observeCloudSpokenText = (text: string): void => {
      const inferred = recordDesktopObservedSpokenText(text, {
        appLanguage: localeContext.appLanguage,
        deviceLanguageTag: localeContext.deviceLanguageTag,
      });
      if (inferred && process.platform === 'darwin') {
        warmMacOnDeviceSpeechAssets(inferred);
      }
    };
    const hybridAsr = localHybridAsr
      ? new HybridAsrProvider({
          cloud: cloudProvider,
          local: localHybridAsr.provider,
          preferLocalFinalOnSlowStart: localHybridAsr.kind === 'macos-speech',
          onCloudTranscriptObserved: observeCloudSpokenText,
          onStatusChanged: (status) => {
            if (status.cloudReady && !status.cloudFailed) {
              maybeWarmManagedRefiner();
            }
          },
        })
      : null;
    const asrProvider: AsrProvider = hybridAsr ?? cloudProvider;
    if (canRefine && effectiveRefinerProfile) {
      const customCacheScope = payload?.refinementCacheScope;
      try {
        if (voiceContext) {
          managedRefinerCacheScope = customCacheScope
            ?? `${VOICE_INPUT_REFINEMENT_CACHE_SCOPE}:${CINDY_MANAGED_REFINER_PROVIDER}`;
          refiner = new DictationRefiner({
            client: createVoiceInputTextModelClient(effectiveRefinerProfile, {
              beforeDispatch: () => {
                if (admission.cancelled) throw new Error('voice input cancelled');
                if (hybridAsr?.getStatus().cloudFailed) throw new Error('cloud voice service unavailable');
                assertVoiceInputOwnerScopeCurrent(ownerScopeKey);
              },
              timeoutMs: VOICE_INPUT_MANAGED_REFINER_IDLE_TIMEOUT_MS,
              voiceContext,
              onUsage: ({ servedModel, ...usage }) => {
                if (!runId) return;
                const servedProvider = servedModel
                  ? resolveServedRefinerProviderForUsage(servedModel)
                  : null;
                emit({
                  type: 'usage',
                  runId,
                  refinement: {
                    ...usage,
                    refinerProvider: servedProvider ?? CINDY_MANAGED_REFINER_PROVIDER,
                  },
                });
              },
            }),
            model: CINDY_MANAGED_REFINER_PROVIDER,
            contextProvider: () => (
              voiceContext.supportsRefinementContextField?.('activeApp')
                ? refinementContext
                : omitActiveAppFromRefinementContext(refinementContext)
            ),
            promptCacheScope: customCacheScope
              ?? `${VOICE_INPUT_REFINEMENT_CACHE_SCOPE}:${CINDY_MANAGED_REFINER_PROVIDER}`,
          });
        } else {
          const refinerAttempts: FallbackTextModelAttempt[] = readyRefinerProfiles.map((profile) => ({
            profileId: profile.id as VoiceInputRefinerProviderKind,
            model: profile.model,
            client: guardRefinerClientAgainstUnavailableRoute(
              profile,
              createVoiceInputTextModelClient(profile, {
                beforeDispatch: () => {
                  if (admission.cancelled) throw new Error('voice input cancelled');
                  assertVoiceInputOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot);
                  assertRefinerRouteAvailable(profile);
                },
                timeoutMs: VOICE_INPUT_REFINER_IDLE_TIMEOUT_MS,
                onUsage: (usage) => {
                  if (!runId) return;
                  emit({ type: 'usage', runId, refinement: { ...usage, refinerProvider: profile.id } });
                },
              }),
            ),
            promptCacheScope: customCacheScope
              ? undefined
              : `${VOICE_INPUT_REFINEMENT_CACHE_SCOPE}:${profile.id}`,
          }));
          refiner = new DictationRefiner({
            client: new FallbackTextModelClient(refinerAttempts),
            model: effectiveRefinerProfile.model,
            contextProvider: () => refinementContext,
            promptCacheScope: customCacheScope
              ?? `${VOICE_INPUT_REFINEMENT_CACHE_SCOPE}:${effectiveRefinerProfile.id}`,
          });
        }
      } catch (error) {
        log.warn('voice input refiner create failed, continuing with raw ASR text', {
          refinerProvider: effectiveRefinerProfile.id,
          refinerModel: effectiveRefinerProfile.model,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    let firstAsrConnectedMs: number | undefined;
    let asrConnectionCount = 0;
    let submissionReported = false;
    let terminalReported = false;
    const timelineEvents = new Map<string, VoiceTimelineEvent>();
    const logger = new VoiceTimelineLogger((timelineEvent) => {
      const timelineSummary = summarizeTimelineEventForLog(timelineEvent);
      log.debug('timeline', timelineSummary);
      if (
        timelineEvent.type === 'asr_stall_warning' ||
        timelineEvent.type === 'asr_recovery_attempted' ||
        timelineEvent.type === 'asr_recovery_failed' ||
        timelineEvent.type === 'asr_session_rotation_failed' ||
        timelineEvent.type === 'asr_stop_error_ignored' ||
        timelineEvent.type === 'transcript_salvaged'
      ) {
        log.warn(timelineEvent.type.replace(/_/g, ' '), timelineSummary);
      }
      timelineEvents.set(`${timelineEvent.runId}:${timelineEvent.type}`, timelineEvent);
      if (timelineEvent.type === 'asr_connected') {
        firstAsrConnectedMs ??= Math.round(timelineEvent.elapsedMs);
        asrConnectionCount += 1;
      }
      if (timelineEvent.type === 'submitted' && !admission.cancelled && !event.sender.isDestroyed()) {
        const hybridStatus = hybridAsr?.getStatus();
        submissionReported = true;
        const provider = hybridStatus?.activeSource === 'local' && localHybridAsr
          ? localHybridAsr.kind
          : cloudProvider.activeProviderKind;
        log.info('latency summary', {
          ...summarizeVoiceLatency(timelineEvents, timelineEvent, provider, hybridStatus),
          firstAsrConnectedMs,
          asrConnectionCount,
          pressPrewarmed: Boolean(claimedPrewarm),
        });
      } else if (timelineEvent.type === 'speculative_refine_skipped') {
        log.info('speculative refinement skipped', summarizeTimelineEventForLog(timelineEvent));
      } else if (timelineEvent.type === 'refine_accepted' || timelineEvent.type === 'refine_rejected') {
        const start = timelineEvents.get(`${timelineEvent.runId}:start_clicked`);
        const submitted = timelineEvents.get(`${timelineEvent.runId}:submitted`);
        log.info('refinement latency summary', {
          submittedToRefineMs: submitted ? Math.max(0, timelineEvent.at - submitted.at) : undefined,
          runId: timelineEvent.runId,
          outcome: timelineEvent.type === 'refine_accepted' ? 'accepted' : 'rejected',
          ...(timelineEvent.type === 'refine_rejected'
            ? { reason: classifyRefinementRejectionReason(timelineEvent.reason) }
            : {}),
          ...(typeof timelineEvent.basedOnText === 'string'
            ? { basedOnChars: timelineEvent.basedOnText.length }
            : {}),
          ...(typeof timelineEvent.refinedText === 'string'
            ? { refinedChars: timelineEvent.refinedText.length }
            : {}),
          elapsedMs: timelineEvent.elapsedMs === undefined ? undefined : Math.round(timelineEvent.elapsedMs),
          totalMs: start ? Math.max(0, timelineEvent.at - start.at) : undefined,
        });
      }
      logRefineSummary(timelineEvent, refinementContext);
      if (runId) emit({ type: 'timeline', runId, event: timelineEvent });
    });

    const audioGate = getSpeakerFilterService().createGate(voiceInputDataStore.getSettings(), () => {
      if (runId) emit({ type: 'speaker-filtered', runId });
    });
    const controller = new VoiceInputController({
      asr: asrProvider,
      refiner,
      audioGate,
      pauseRefinementEnabled: true,
      prefetchShortSentence: true,
      refineRequestBudget: voiceContext ? () => voiceContext.refineRequestBudget() : undefined,
      sessionRotation: voiceContext
        ? { getMaxSessionMs: () => voiceContext.maxSessionMs() }
        : undefined,
      recoveryErrorMessage: alwaysLocal
        ? (error) => {
          const modelReady = getLocalAsrService().isReady();
          log.warn('local-only ASR stop failed', {
            stage: 'stop',
            modelReady,
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return modelReady ? undefined : VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE;
        }
        : (voiceContext ? getVoiceInputRateLimitMessage : undefined),
      logger,
      callbacks: {
        onStateChanged: (state, outcome) => {
          if (runId && outcome && !submissionReported && !terminalReported) {
            terminalReported = true;
            const salvaged = timelineEvents.get(`${runId}:transcript_salvaged`);
            log.info('ended without submission summary', {
              runId,
              outcome: admission.cancelled ? 'cancelled' : outcome,
              stopped: timelineEvents.has(`${runId}:stop_clicked`),
              hadDraft: timelineEvents.has(`${runId}:draft_changed`),
              transcriptKept: salvaged?.type === 'transcript_salvaged' && salvaged.accepted,
            });
          }
          if (runId) emit({ type: 'state', runId, state, outcome });
        },
        onDraftChanged: (text, segment, source) => {
          if (runId) emit({ type: 'draft', runId, text, segment, source });
        },
        onSubmitted: (text, segment) => {
          if (admission.cancelled || event.sender.isDestroyed()) return undefined;
          if (!hybridAsr && !alwaysLocal && text.trim()) {
            observeCloudSpokenText(text);
          }
          if (runId) emit({ type: 'submitted', runId, text, segment });
          return makeEditableRange(text, segment);
        },
        applyRefinement: (range, refinedText) => {
          if (!runId) return false;
          emit({
            type: 'refined',
            runId,
            text: refinedText,
            segment: makeRefinedSegment(refinedText, range),
            range,
          });
          return true;
        },
        onError: (message, code, details) => {
          if (runId) emit({ type: 'error', runId, message, code, transcriptKept: details?.transcriptKept });
        },
      },
    });

    connectingDictationProviders++;
    try {
      runId = await controller.start();
      if (!isStartCurrent()) {
        await controller.cancel();
        await disposeVoiceInputProvider(asrProvider, 'sender_or_owner_changed_before_active', {
          sourceLanguage: payload?.sourceLanguage,
          refinementEnabled: Boolean(refiner),
        });
        unregisterActiveInlineVoiceInputWebContents(event.sender.id);
        return invalidStart;
      }
      startedSuccessfully = true;
      maybeWarmManagedRefiner();
      if (refinerAuthErrorReason) {
        emit({
          type: 'auth-required',
          runId,
          provider: primaryRefinerProfile?.id ?? 'codex',
          reason: refinerAuthErrorReason,
        });
      }
      activeByWebContentsId.set(event.sender.id, {
        admission,
        recordingId: payload?.recordingId,
        controller,
        provider: asrProvider,
        sourceLanguage: payload?.sourceLanguage,
        refinementEnabled: Boolean(refiner),
      });
      syncWakeWordDictationPause();
      registerVoiceInputWebContentsDestroyedCleanup(event.sender);
      log.info('started', {
        runId,
        webContentsId: event.sender.id,
        asrLanguageHint: asrLanguageHint ?? '<auto-detect>',
        refineSourceLanguage,
        provider: cloudProvider.activeProviderKind ?? readiness.provider,
        providerModel: cloudProvider.activeProviderKind
          ? resolveVoiceInputProviderModel(cloudProvider.activeProviderKind)
          : readiness.providerModel,
        hybridLocalProvider: localHybridAsr?.kind,
        hybridLocalLocale: localHybridAsr?.locale,
        asrChain,
        refiner: refiner ? effectiveRefinerProfile?.model : undefined,
        refinerProvider: refiner ? effectiveRefinerProfile?.id : undefined,
        refinerChain: refiner ? readyRefinerProfiles.map((profile) => profile.id) : undefined,
        speakerFilter: Boolean(audioGate),
        refinementEnabled: Boolean(refiner),
        refinementRequested: shouldRefine,
        refinementContext: refiner ? summarizeRefinementContext(refinementContext) : undefined,
      });
      return { ok: true, runId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('start failed', { error: message });
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      await cleanupVoiceInputProvider(asrProvider, 'start_failed');
      return {
        ok: false,
        error: voiceContext
          ? (getVoiceInputRateLimitMessage(error) ?? CINDY_VOICE_SERVICE_UNAVAILABLE_MESSAGE)
          : message,
      };
    } finally {
      connectingDictationProviders--;
    }
  };
  ipcMain.handle('voice-input:start', async (event, payload: StartPayload | undefined): Promise<StartResult> => {
    const ownerScopeKey = activeOwnerScopeKey();
    const auxiliaryChainSnapshot = getEffectiveAuxiliaryModelChainSnapshot();
    if (hasVoiceConversationLease() && !(await ensureVoiceConversationSuspendedForDictation())) {
      return { ok: false, error: VOICE_CONVERSATION_ACTIVE_MESSAGE };
    }
    pendingDictationStarts++;
    syncWakeWordDictationPause();
    try {
      return await voiceInputOperations.run(event.sender.id,
        async () => {
          try {
            const result = await startVoiceInput(event, payload, ownerScopeKey, auxiliaryChainSnapshot);
            if (!result.ok) await restoreSystemAudioForSender(event.sender.id, payload?.recordingId);
            return result;
          } catch (error) {
            await restoreSystemAudioForSender(event.sender.id, payload?.recordingId);
            throw error;
          }
        });
    } finally {
      pendingDictationStarts--;
      maybeResumeVoiceConversationAfterDictation();
    }
  });

  ipcMain.on('voice-input:audio', (event, payload: AudioPayload | undefined) => {
    const active = activeByWebContentsId.get(event.sender.id);
    if (!active || !payload?.pcm16k) return;
    active.controller.appendAudio(payload.pcm16k, payload.trace);
  });

  ipcMain.handle('voice-input:audio-drain', (): { ok: true } => ({ ok: true }));

  const stopVoiceInput = async (event: Electron.IpcMainInvokeEvent): Promise<{ ok: true } | { ok: false; error: string }> => {
    const active = activeByWebContentsId.get(event.sender.id);
    if (!active) {
      await restoreSystemAudioForSender(event.sender.id);
      maybeResumeVoiceConversationAfterDictation();
      return { ok: true };
    }
    try {
      await active.controller.stop();
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('stop failed', { error: message });
      return { ok: false, error: message };
    } finally {
      unregisterActiveInlineVoiceInputWebContents(event.sender.id);
      activeByWebContentsId.delete(event.sender.id);
      await disposeVoiceInputProvider(active.provider, 'stop_completed', {
        sourceLanguage: active.sourceLanguage,
        refinementEnabled: active.refinementEnabled,
      });
      await restoreSystemAudioForSender(event.sender.id, active.recordingId);
      maybeResumeVoiceConversationAfterDictation();
    }
  };
  ipcMain.handle('voice-input:stop', (event) =>
    voiceInputOperations.run(event.sender.id, () => stopVoiceInput(event)));

  const cancelVoiceInput = async (event: Electron.IpcMainInvokeEvent, payload?: { runId?: string }): Promise<{ ok: true }> => {
    const active = activeByWebContentsId.get(event.sender.id);
    const requestedRunId = typeof payload?.runId === 'string' ? payload.runId : undefined;
    log.debug('voice input cancel requested', {
      webContentsId: event.sender.id,
      requestedRunId,
      activeRunId: active?.controller.id,
      hasActiveRun: Boolean(active),
    });
    if (requestedRunId && active?.controller.id !== requestedRunId) return { ok: true };
    try {
      if (active) await active.controller.cancel();
    } finally {
      if (active) {
        unregisterActiveInlineVoiceInputWebContents(event.sender.id);
        activeByWebContentsId.delete(event.sender.id);
        await disposeVoiceInputProvider(active.provider, 'cancel_completed', {
          sourceLanguage: active.sourceLanguage,
          refinementEnabled: active.refinementEnabled,
        });
      }
      await restoreSystemAudioForSender(event.sender.id, active?.recordingId);
      maybeResumeVoiceConversationAfterDictation();
    }
    return { ok: true };
  };
  ipcMain.handle('voice-input:cancel', (event, payload?: { runId?: string }) => {
    const active = activeByWebContentsId.get(event.sender.id);
    if (active && (!payload?.runId || payload.runId === active.controller.id)) active.admission.cancelled = true;
    return voiceInputOperations.run(event.sender.id, () => cancelVoiceInput(event, payload));
  });
}

async function cleanupVoiceInputProvider(provider: AsrProvider, reason: string): Promise<void> {
  try {
    await provider.stop();
  } catch (error) {
    log.debug('voice input provider stop failed during cleanup', {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await disposeVoiceInputProvider(provider, reason);
}

type DisposeVoiceInputProviderOptions = {
  sourceLanguage?: string;
  refinementEnabled?: boolean;
};

async function disposeVoiceInputProvider(
  provider: AsrProvider,
  reason: string,
  options?: DisposeVoiceInputProviderOptions,
): Promise<void> {
  try {
    await provider.dispose?.();
  } catch (error) {
    log.warn('voice input provider dispose failed', {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (
    (reason === 'stop_completed' || reason === 'cancel_completed') &&
    isRealtimeAsrProvider(resolveVoiceInputAsrChain()[0] ?? resolveVoiceInputProviderKind())
  ) {
    void prewarmVoiceInputProvider(options);
  }
}

function makeEditableRange(text: string, segment: SpeechSegment): EditableRange {
  return {
    id: segment.id,
    segmentIds: [segment.id],
    startOffset: 0,
    endOffset: text.length,
    userTouched: false,
  };
}

function makeRefinedSegment(text: string, range: EditableRange): SpeechSegment {
  return {
    id: `${range.id}:refined`,
    source: 'mic',
    status: 'refined',
    text,
    updatedAt: Date.now(),
  };
}

async function restoreSystemAudioForSender(webContentsId: number, recordingId?: string): Promise<void> {
  try {
    await releaseSystemAudioForSender(webContentsId, recordingId);
  } catch (error) {
    if (!hasWindowsMuteDiagnostic(error)) {
      log.warn('system audio restore failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

async function releaseSystemAudioForSender(webContentsId: number, recordingId?: string): Promise<void> {
  const owner = audioOwner(webContentsId, recordingId);
  const lease = recordingId === undefined ? undefined : recordingAudioOwners.get(webContentsId)?.get(recordingId);
  const muteGeneration = lease?.muteGeneration;
  await systemAudioMuteGuard.restore(owner);
  if (recordingId !== undefined) {
    const owners = recordingAudioOwners.get(webContentsId);
    if (owners?.get(recordingId) === lease && lease?.muteGeneration === muteGeneration) {
      owners?.delete(recordingId);
    }
    if (owners?.size === 0) recordingAudioOwners.delete(webContentsId);
  }
}

function logRefineSummary(event: VoiceTimelineEvent, context: DictationRefinementContext): void {
  if (event.type !== 'refine_accepted' && event.type !== 'refine_rejected') return;
  log.debug('refine_summary', {
    runId: event.runId,
    accepted: event.type === 'refine_accepted',
    ...(event.type === 'refine_rejected' ? { reason: classifyRefinementRejectionReason(event.reason) } : {}),
    elapsedMs: event.elapsedMs === undefined ? undefined : Math.round(event.elapsedMs),
    basedOnChars: event.basedOnText?.length,
    refinedChars: event.refinedText?.length,
    context: summarizeRefinementContext(context),
  });
}
