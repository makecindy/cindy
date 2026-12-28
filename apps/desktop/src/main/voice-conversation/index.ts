import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { loadGatewayRealtimeGuide, peekGatewayRealtimeGuide } from '../model-access/index.js';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import { richAnswerText } from '@cindy/maker-shared/rich-answer';
import { remoteMessageCompletesTurn } from '@cindy/maker-shared/remote-turn-cost';
import { isTopLevelTitleAssistant } from '../localDb/latestMessageText.logic.js';
import { getDbClient } from '../localDb/client/current.js';
import { visibleMessageText } from '../localDb/conversationSearch.pure.js';
import { getWakeWordService } from '../voice-input/wake-word/service.js';
import { createHash } from 'node:crypto';
import { CompanionCallDialogue, CompanionSpeechUnsupportedError } from './dialogue.js';
import {
  normalizeRealtimeVoiceSelection,
  normalizeRealtimeVoiceTier,
  normalizeRealtimeVoiceTierVoicePreference,
} from '../../shared/realtimeVoice.js';
import { loadSpeechVoices } from './voices.js';
import { realtimeCustomVoiceConnection, realtimeModels, resolveRealtimeConnection, type RealtimeConnection } from './realtimeModels.js';
import { realtimeHeaders, realtimeSocketUrl } from './realtimeProtocol.js';
import { ipcMain, webContents, type IpcMainInvokeEvent } from 'electron';
import type { AsrProvider, AudioGate } from '@cindy/voice-input-core';
import { isScopedPeer } from '@cindy/device-link';
import { isLoopbackProviderUrl, storedCustomProviderId } from '@cindy/model-providers';
import {
  normalizeCompanionVoiceOverride,
  normalizeVoiceCallMode,
  normalizeVoiceConversationSelection,
  normalizeSpeechModelSelection,
  type VoiceConversationPreference,
} from '../../shared/voiceConversation.js';
import {
  getActiveCatalog,
  getXdGatewayModels,
  getXdRealtimeVoiceDefaults,
} from '../maker-host/active-catalog.js';
import { readCachedGenericOAuthAccessToken, readGenericOAuthAccessToken } from '../maker-host/generic-oauth.desktop.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../maker-host/model-visibility-mirror.js';
import { getProviderSecretStore, readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { getAppCapabilities } from '../appCapabilities.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { hasCommittedOwner } from '../ownerContext.js';
import { getBotRemoteResourceSource } from '../localDb/ipc/bots.js';
import { isProviderModelRouteDisabled } from '../utility-model/oneShotCandidates.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
} from '../security/trustedAppRenderer.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { voiceCallCoordinator } from './callCoordinator.js';
import type {
  VoiceCallCommand,
  VoiceCallStatus,
  VoiceCallStatusUpdate,
} from '../../shared/voiceConversation.js';
import { VoiceConversationService } from './service.js';
import {
  clearOpeningGreetingAudioCache,
  configureOpeningGreetingAudioCacheDir,
} from './realtimeSession.js';
import { RemoteVoiceCallBridge } from './remoteBridge.js';
import {
  DesktopRemoteVoiceClient,
  type DesktopRemoteVoiceTransport,
} from './remoteClient.js';
import { SpeechError } from './speechError.js';
import { resolveSpeechConnection, resolveSpeechConnectionForRequest, speechModels, type SpeechCatalogDeps } from './models.js';
import {
  companionVoicePreference,
  globalVoicePreference,
  resolveEffectiveVoiceCallConfig,
  updateCompanionVoiceOverride,
  updateCompanionVoicePreference,
  reconcileRealtimeTierVoicePreference,
  updateGlobalOpeningGreeting,
  updateGlobalRealtimePreference,
  updateGlobalRealtimeTierPreference,
  updateGlobalSpeechPreference,
  updateGlobalVoiceMode,
  updateRealtimeVoicePreference,
  updateSentencePlaybackPreference,
} from './preferences.js';
import { hasEnabledGhostAssistantHook } from '../cindy-brain/index.js';
import type { VoiceInputSettings } from '../../shared/voiceInputData.js';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { classifyVoiceExit, isVoiceSessionBindingValid } from './semanticExit.js';
import { runVoiceConductorBenchmark } from './benchmark/index.js';

const log = createLogger('voice-conversation');
const voiceIpcReasons = new Set([
  'busy', 'call_ended', 'call_binding_changed', 'call_context_unavailable', 'call_model_unavailable',
  'call_owner_changed', 'call_profile_unavailable', 'call_record_unavailable', 'changing_account',
  'connection_changed', 'dev_only', 'input_ended', 'invalid_companion', 'invalid_handoff',
  'invalid_realtime_model', 'invalid_reply', 'invalid_session', 'model_unavailable', 'playback_only',
  'preview_ended', 'quota_exceeded', 'realtime_guide_outdated', 'realtime_unavailable',
  'remote_host_offline', 'remote_model_unavailable', 'remote_unsupported_host', 'speech_model_required',
  'VOICE_PREFERENCE_CHANGED',
]);

function voiceIpcFailureReason(error: unknown): string {
  if (error instanceof CompanionSpeechUnsupportedError) return 'call_model_unavailable';
  if (error instanceof SpeechError || isIpcError(error)) return error.code;
  return error instanceof Error && voiceIpcReasons.has(error.message) ? error.message : 'unknown';
}

export interface VoiceSettingsHostApi {
  selfPreference(botId: string): Promise<ReturnType<typeof selfVoicePreference>>;
  models(): ReturnType<VoiceConversationService['models']>;
  voices(selection: unknown): ReturnType<VoiceConversationService['voices']>;
  preference(botId: unknown): Promise<VoiceConversationPreference>;
  setPreference(botId: unknown, value: unknown, sentencePlayback: unknown, expectedRevision?: string): Promise<VoiceConversationPreference>;
}
function selfVoicePreference(settings: VoiceInputSettings, botId: string) {
  const value = companionVoicePreference(settings, botId);
  const sources = {
    selection: Object.hasOwn(settings.conversationSelections ?? {}, botId) ? 'teammate' : 'device',
    sentencePlayback: Object.hasOwn(settings.conversationSentencePlayback ?? {}, botId) ? 'teammate' : 'device',
  };
  const revision = createHash('sha256').update(JSON.stringify([value, sources])).digest('hex');
  return { ...value, sources, revision };
}

let settingsApi: VoiceSettingsHostApi | null = null;
export function getVoiceSettingsHostApi(): VoiceSettingsHostApi | null {
  return settingsApi;
}

let remoteVoiceBridge: RemoteVoiceCallBridge | null = null;
let configuredRemoteVoiceTransport: DesktopRemoteVoiceTransport | null = null;
let greetingCacheInvalidationBound = false;
export function getRemoteVoiceCallBridge(): RemoteVoiceCallBridge | null {
  return remoteVoiceBridge;
}
export function configureDesktopRemoteVoiceTransport(
  transport: DesktopRemoteVoiceTransport | null,
): void {
  configuredRemoteVoiceTransport = transport;
}

function readVoiceCallStatusUpdate(raw: unknown): VoiceCallStatusUpdate | null {
  const value = requireObject(raw);
  if (value.status === null) return { status: null };
  if (typeof value.ready === 'boolean') return { ready: value.ready };
  if (typeof value.level === 'number' && Number.isFinite(value.level))
    return { level: value.level };
  const status = value.status as Partial<VoiceCallStatus> | undefined;
  return status && typeof status === 'object' && typeof status.open === 'boolean'
    ? { status: status as VoiceCallStatus }
    : null;
}

function readVoiceCallCommand(raw: unknown): VoiceCallCommand {
  const value = requireObject(raw);
  const sessionId = boundedString(value.sessionId, 'sessionId', 256);
  if (value.type === 'start') {
    const bot = requireObject(value.bot);
    const optional = (key: string, limit: number) => {
      const text = bot[key];
      return typeof text === 'string' && text.length <= limit ? { [key]: text } : {};
    };
    const isSession = bot.kind === 'session';
    const wakeEpoch =
      typeof value.wakeEpoch === 'number' && Number.isSafeInteger(value.wakeEpoch) ? value.wakeEpoch : undefined;
    const id = isSession
      ? typeof bot.id === 'string' && bot.id.length <= 256
        ? bot.id.trim()
        : ''
      : boundedString(bot.id, 'botId', 256);
    let deviceId: string | undefined;
    if (bot.deviceId !== undefined && bot.deviceId !== '') {
      const candidate = boundedString(bot.deviceId, 'deviceId', 256).trim();
      if (isScopedPeer(candidate)) throwIpcError('INVALID_PARAMS', 'Invalid deviceId');
      deviceId = candidate;
    }
    return {
      type: 'start',
      sessionId,
      ...(wakeEpoch !== undefined ? { wakeEpoch } : {}),
      bot: {
        id,
        name: boundedString(bot.name, 'botName', 256),
        ...(isSession ? { kind: 'session' as const } : {}),
        ...(deviceId ? { deviceId } : {}),
        ...(deviceId ? optional('deviceName', 256) : {}),
        ...optional('projectName', 256),
        ...optional('templateId', 256),
        ...optional('avatar', 4_096),
        ...optional('avatarColor', 64),
      },
    };
  }
  if (
    !['end', 'mute', 'interrupt', 'send', 'cancel-exit', 'resume'].includes(
      value.type as string,
    )
  )
    throwIpcError('INVALID_PARAMS', 'Invalid call command');
  const wakeEpoch =
      (value.type === 'resume' || value.type === 'end') &&
      typeof value.wakeEpoch === 'number' && Number.isSafeInteger(value.wakeEpoch)
      ? value.wakeEpoch
      : undefined;
  return {
    type: value.type,
    sessionId,
    ...(wakeEpoch !== undefined ? { wakeEpoch } : {}),
  } as VoiceCallCommand;
}

function boundedString(value: unknown, name: string, limit: number): string {
  const text = requireString(value, name);
  if (!text.trim() || text.length > limit) throwIpcError('INVALID_PARAMS', `Invalid ${name}`);
  return text;
}

export type VoiceConversationDictationCoordinator = {
  canSuspendForDictation(): boolean;
  suspendForDictation(): Promise<boolean>;
  resumeFromDictation(): Promise<void>;
};

export function registerVoiceConversationIpc(deps: {
  createProvider(): Promise<AsrProvider>;
  createAudioGate(onFiltered: () => void): AudioGate | undefined;
  hasDictation(): boolean;
  getSettings(): VoiceInputSettings;
  updateSettings(patch: Partial<VoiceInputSettings>): VoiceInputSettings;
  getRemoteTransport?(): DesktopRemoteVoiceTransport | null;
}): VoiceConversationDictationCoordinator {
  configureOpeningGreetingAudioCacheDir(() =>
    !isAppSessionBoundaryPending() && hasCommittedOwner()
      ? ownerScopedUserDataPath('voice-opening-greeting-cache')
      : null,
  );
  if (!greetingCacheInvalidationBound && typeof onAppSessionInvalidated === 'function') {
    greetingCacheInvalidationBound = true;
    onAppSessionInvalidated(() => {
      clearOpeningGreetingAudioCache({ includeDisk: false });
    });
  }
  const catalogDeps = (): SpeechCatalogDeps => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    return {
      catalog: getActiveCatalog(),
      gatewayModels: getXdGatewayModels(),
      realtimeVoiceDefaults: getXdRealtimeVoiceDefaults(),
      realtimeGuide: peekGatewayRealtimeGuide,
      gatewayAllowed: getAppCapabilities().canUseCindyGateway,
      disabled: isProviderModelRouteDisabled,
      visibilityOverride: getModelVisibilityOverride,
      readKey: readCustomProviderKey,
      readOAuthToken: (providerId, oauth) => readCachedGenericOAuthAccessToken(storedCustomProviderId(providerId), oauth),
      readOAuthTokenForRequest: (providerId, oauth) => readGenericOAuthAccessToken(storedCustomProviderId(providerId), oauth),
      gatewayConnection: () => ({
        baseUrl: effectiveXdGatewayBaseUrl(),
        apiKey: getProviderSecretStore().get('xd') ?? '',
      }),
    };
  };
  const prepareRealtimeModels = async () => {
    const owner = activeOwnerScopeKey();
    await Promise.all(realtimeModels(catalogDeps()).filter(model => model.providerId === 'xd')
      .map(model => loadGatewayRealtimeGuide(model.id)));
    if (activeOwnerScopeKey() !== owner) throw new Error('changing_account');
    return realtimeModels(catalogDeps());
  };
  const assertCompanion = async (botId: string, sessionId: string) => {
    const bot = await getBotRemoteResourceSource(botId);
    if (bot.hiddenAt !== null || bot.canonicalSessionId !== sessionId)
      throw new Error('invalid_companion');
  };
  const assertSession = async (sessionId: string, allowProviderShare?: boolean) => {
    if (!(await isVoiceSessionBindingValid(sessionId, allowProviderShare))) {
      throw new Error('invalid_session');
    }
  };
  const preferenceBot = async <T>(
    raw: unknown,
    action: (botId: string) => T,
  ): Promise<T> => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    const owner = activeOwnerScopeKey();
    const botId = boundedString(raw, 'botId', 256);
    const bot = await getBotRemoteResourceSource(botId);
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || bot.hiddenAt !== null)
      throw new Error('invalid_companion');
    return action(botId);
  };
  let remoteBridge: RemoteVoiceCallBridge | null = null;
  const service = new VoiceConversationService({
    createDialogue: (selection, emit, nativeResult, nativeProgress, locale, nativeChatSync) =>
      new CompanionCallDialogue({
        ...selection,
        emit,
        nativeResult,
        nativeProgress,
        nativeChatSync,
        getLocale: () => locale || getResolvedMainLocale(),
        getVoiceInputSettings: () => deps.getSettings(),
      }),
    realtimeConnection: selection => resolveRealtimeConnection(catalogDeps(), selection),
    realtimeGuide: loadGatewayRealtimeGuide,
    ...deps,
    log,
    owner: () => (isAppSessionBoundaryPending() ? 'changing-account' : activeOwnerScopeKey()),
    assertCompanion,
    assertSession,
    readCompletedReply: async (sessionId, messageId) => {
      const row = await getDbClient().queryOne<{ content: string; agentMeta: string | null }>(
        `SELECT m.content, m.agent_meta AS agentMeta
         FROM messages m JOIN sessions s ON s.id = m.session_id
         WHERE m.session_id = ? AND m.client_id = ? AND m.role = 'assistant'
           AND m.rewind_at IS NULL AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
         LIMIT 1`,
        [sessionId, messageId],
      );
      if (!row?.agentMeta) return '';
      const meta = JSON.parse(row.agentMeta);
      if (!remoteMessageCompletesTurn({ role: 'assistant', agentMeta: meta }) || !isTopLevelTitleAssistant(meta) ||
          meta.assistantPhase === 'commentary' || meta.voiceCall || meta.systemCardType) return '';
      const body = visibleMessageText('assistant', row.content, { preserveWhitespace: true });
      return richAnswerText(stripGoalVerdictBlock(body));
    },
    models: () => speechModels(catalogDeps()),
    connection: (selection) => resolveSpeechConnection(catalogDeps(), selection),
    prepareConnection: (selection) => resolveSpeechConnectionForRequest(catalogDeps(), selection),
    fetch: outboundFetch,
    hasReplyHook: hasEnabledGhostAssistantHook,
    classifyExit: classifyVoiceExit,
    emit: (sender, event) => {
      if (typeof sender === 'string') {
        remoteBridge?.handleServiceEvent(sender, event);
        return;
      }
      const target = webContents.fromId(sender);
      if (target && !target.isDestroyed()) target.send('voice-conversation:event', event);
    },
  });
  remoteBridge = new RemoteVoiceCallBridge({
    service,
    assertCompanion,
    assertSession,
    supportsReplyPlayback: true,
    assertCompanionBot: async (botId) => {
      const bot = await getBotRemoteResourceSource(botId);
      if (bot.hiddenAt !== null) throw new Error('invalid_companion');
    },
    isChangingAccount: () => isAppSessionBoundaryPending(),
    readPreference: (botId) => companionVoicePreference(deps.getSettings(), botId),
    readSettings: () => deps.getSettings(),
    writeRealtimePreference: (botId, selection) =>
      preferenceBot(botId, (verifiedBotId) => {
        if (selection) resolveRealtimeConnection(catalogDeps(), selection);
        return companionVoicePreference(
          deps.updateSettings(
            updateRealtimeVoicePreference(deps.getSettings(), verifiedBotId, selection),
          ),
          verifiedBotId,
        );
      }),
    writeGlobalSettings: async (patch) => {
      if (isAppSessionBoundaryPending()) throw new Error('changing_account');
      let next = deps.getSettings();
      const mergedPatch: Partial<VoiceInputSettings> = {};
      if ('mode' in patch && patch.mode !== undefined) {
        Object.assign(mergedPatch, updateGlobalVoiceMode(patch.mode));
      }
      if (
        ('realtimeTier' in patch && patch.realtimeTier !== undefined) ||
        ('realtimeTierVoice' in patch && patch.realtimeTierVoice !== undefined)
      ) {
        const tier =
          patch.realtimeTier !== undefined
            ? patch.realtimeTier
            : (globalVoicePreference(next).realtimeTier ?? 'standard');
        Object.assign(
          mergedPatch,
          reconcileRealtimeTierVoicePreference(
            next,
            tier,
            patch.realtimeTierVoice,
            realtimeModels(catalogDeps()),
          ),
        );
      }
      if ('realtimeSelection' in patch && patch.realtimeSelection !== undefined) {
        if (patch.realtimeSelection) {
          resolveRealtimeConnection(catalogDeps(), patch.realtimeSelection);
        }
        Object.assign(
          mergedPatch,
          updateGlobalRealtimePreference(next, patch.realtimeSelection),
        );
      }
      if ('speechSelection' in patch && patch.speechSelection !== undefined) {
        if (patch.speechSelection) {
          resolveSpeechConnection(catalogDeps(), patch.speechSelection);
        }
        Object.assign(
          mergedPatch,
          updateGlobalSpeechPreference(patch.speechSelection, undefined),
        );
      }
      if ('sentencePlayback' in patch && patch.sentencePlayback !== undefined) {
        Object.assign(
          mergedPatch,
          updateGlobalSpeechPreference(undefined, patch.sentencePlayback),
        );
      }
      if ('openingGreeting' in patch && patch.openingGreeting !== undefined) {
        Object.assign(mergedPatch, updateGlobalOpeningGreeting(patch.openingGreeting));
      }
      if ('playInteractionSound' in patch && patch.playInteractionSound !== undefined) {
        mergedPatch.playInteractionSound = patch.playInteractionSound;
      }
      next = deps.updateSettings(mergedPatch);
      return globalVoicePreference(next);
    },
    writeCompanionOverride: (botId, override) =>
      preferenceBot(botId, (verifiedBotId) =>
        companionVoicePreference(
          deps.updateSettings(
            updateCompanionVoiceOverride(deps.getSettings(), verifiedBotId, override),
          ),
          verifiedBotId,
        ),
      ),
    waitForCatalogReady: () => waitForModelVisibilityMirror(),
    realtimeModels: () => realtimeModels(catalogDeps()),
    prepareRealtimeModels,
    prepareRealtimeGuide: async modelId => {
      const owner = activeOwnerScopeKey();
      await loadGatewayRealtimeGuide(modelId);
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('changing_account');
    },
    speechModels: () => speechModels(catalogDeps()),
    log,
  });
  remoteVoiceBridge = remoteBridge;
  const remoteClient = new DesktopRemoteVoiceClient({
    getTransport: () => deps.getRemoteTransport?.() ?? configuredRemoteVoiceTransport,
    hasDictation: deps.hasDictation,
    isBusy: () => service.isBusy(),
    isAccountChanging: () => isAppSessionBoundaryPending(),
    owner: () => (isAppSessionBoundaryPending() ? 'changing-account' : activeOwnerScopeKey()),
    createAudioGate: deps.createAudioGate,
    emit: (sender, event) => {
      const target = webContents.fromId(sender);
      if (target && !target.isDestroyed()) target.send('voice-conversation:event', event);
    },
    log,
    onAppSessionInvalidated:
      typeof onAppSessionInvalidated === 'function' ? onAppSessionInvalidated : undefined,
  });
  const catalogRequests = new Map<number, { id: string; controller: AbortController }>();
  const observed = new Set<number>();
  const observe = (event: IpcMainInvokeEvent): void => {
    if (observed.has(event.sender.id)) return;
    const sender = event.sender.id;
    observed.add(sender);
    const released = () => {
      catalogRequests.get(sender)?.controller.abort();
      catalogRequests.delete(sender);
      void service.end(sender);
      void remoteClient.end(sender);
      voiceCallCoordinator.windowGone(sender);
    };
    onceWebContentsEvent(event.sender, 'destroyed', () => {
      observed.delete(sender);
      released();
    });
    onWebContentsEvent(event.sender, 'did-navigate', released);
  };
  const handle = (
    name: string,
    action: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void => {
    ipcMain.handle(`voice-conversation:${name}`, async (event, ...args: unknown[]) => {
      assertTrustedAppRendererEvent(event);
      try {
        return await action(event, ...args);
      } catch (error) {
        log.warn('IPC operation failed', { operation: name, reason: voiceIpcFailureReason(error) });
        if (isIpcError(error) && error.code === 'VOICE_WAKE_REVOKED') throw error;
        if (error instanceof SpeechError && error.code === 'timeout')
          throwIpcError('VOICE_SPEECH_TIMEOUT', 'Speech response timed out.');
        if (error instanceof Error && error.message === 'realtime_guide_outdated')
          throwIpcError(
            'VOICE_REALTIME_GUIDE_OUTDATED',
            'Realtime voice settings changed. Open Voice settings and try again.',
          );
        if (
          (error instanceof SpeechError && error.code === 'quota') ||
          (error instanceof Error && error.message === 'quota_exceeded')
        )
          throwIpcError('VOICE_QUOTA_EXCEEDED', 'Voice conversation quota exhausted.');
        if (error instanceof Error && error.message === 'busy')
          throwIpcError('VOICE_CONVERSATION_BUSY', 'Another voice session is using the microphone.');
        if (error instanceof CompanionSpeechUnsupportedError)
          throwIpcError('VOICE_MODEL_UNAVAILABLE', error.message);
        if (error instanceof Error && error.message === 'remote_model_unavailable')
          throwIpcError('VOICE_MODEL_UNAVAILABLE', 'Voice conversation model is not configured on the host.');
        if (error instanceof Error && error.message === 'remote_unsupported_host')
          throwIpcError('VOICE_UNSUPPORTED_HOST', 'The remote computer does not support voice calls.');
        if (error instanceof Error && error.message === 'remote_host_offline')
          throwIpcError('VOICE_HOST_OFFLINE', 'The remote computer is offline.');
        throwIpcError('PRECONDITION_FAILED', 'Voice conversation is unavailable.');
      }
    });
  };
  handle('models', async () => {
    await waitForModelVisibilityMirror();
    return service.models();
  });
  handle('realtime-models', async () => {
    await waitForModelVisibilityMirror();
    return prepareRealtimeModels();
  });
  handle('realtime-custom-voices', async (event, raw, requestId) => {
    const id = boundedString(requestId, 'requestId', 64);
    const model = normalizeSpeechModelSelection(raw);
    if (!model?.providerId || !model.agent) throw new Error('invalid_realtime_model');
    const route = { providerId: model.providerId, agent: model.agent, modelId: model.modelId, protocol: 'qwen-audio-realtime' as const };
    const resolve = () => realtimeCustomVoiceConnection(catalogDeps(), route);
    const owner = activeOwnerScopeKey();
    const connection = resolve();
    const identity = JSON.stringify(connection);
    const sender = event.sender.id;
    observe(event);
    catalogRequests.get(sender)?.controller.abort();
    const controller = new AbortController();
    catalogRequests.set(sender, { id, controller });
    try {
      const catalog = await loadSpeechVoices(connection, route.modelId, outboundFetch, () => {
        if (activeOwnerScopeKey() !== owner || JSON.stringify(resolve()) !== identity)
          throw new Error('connection_changed');
      }, undefined, controller.signal);
      return controller.signal.aborted ? { source: 'manual', voices: [] } : catalog;
    } finally {
      if (catalogRequests.get(sender)?.controller === controller) catalogRequests.delete(sender);
    }
  });
  handle('cancel-realtime-custom-voices', (event, rawId) => {
    const id = boundedString(rawId, 'requestId', 64);
    const request = catalogRequests.get(event.sender.id);
    if (request?.id === id) request.controller.abort();
  });
  handle('voices', (_event, raw) => {
    const selection = normalizeSpeechModelSelection(raw);
    if (!selection) throwIpcError('INVALID_PARAMS', 'Invalid speech model');
    return service.voices(selection);
  });
  handle('preview', (event, raw) => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    const value = requireObject(raw);
    const selection = value.mode === 'realtime'
      ? normalizeRealtimeVoiceSelection(value)
      : normalizeVoiceConversationSelection(value);
    if (!selection) throwIpcError('INVALID_PARAMS', 'Invalid preview selection');
    const botId =
      value.botId === undefined || value.botId === ''
        ? undefined
        : boundedString(value.botId, 'botId', 256);
    const sessionId =
      value.sessionId === undefined || value.sessionId === ''
        ? undefined
        : boundedString(value.sessionId, 'sessionId', 256);
    if (botId && !sessionId) throwIpcError('INVALID_PARAMS', 'Invalid sessionId');
    observe(event);
    return service.startPreview(event.sender.id, {
      ...selection,
      previewId: boundedString(value.previewId, 'previewId', 64),
      ...(botId ? { botId } : {}),
      ...(sessionId ? { sessionId } : {}),
      text: boundedString(value.text, 'text', 256),
    });
  });
  handle('read-preview', (event, id) =>
    service.readPreview(event.sender.id, boundedString(id, 'previewId', 64)),
  );
  handle('stop-preview', (event, id) =>
    service.stopPreview(event.sender.id, boundedString(id, 'previewId', 64)),
  );
  const readPreference = (raw: unknown) =>
    preferenceBot(raw, (botId) => companionVoicePreference(deps.getSettings(), botId));
  const writePreference = (raw: unknown, value: unknown, sentencePlayback: unknown, expectedRevision?: string) =>
    preferenceBot(raw, (botId) => {
      const settings = deps.getSettings();
      if (expectedRevision !== undefined && expectedRevision !== selfVoicePreference(settings, botId).revision)
        throw new Error('VOICE_PREFERENCE_CHANGED');
      const patch: Partial<VoiceInputSettings> = {};
      if (value !== undefined) {
        const selection = value === null ? null : normalizeVoiceConversationSelection(value);
        if (selection === undefined) throwIpcError('INVALID_PARAMS', 'Invalid speech selection');
        if (selection?.speed !== undefined) resolveSpeechConnection(catalogDeps(), selection);
        patch.conversationSelections = updateCompanionVoicePreference(settings, botId, selection);
      }
      if (sentencePlayback !== undefined) {
        if (sentencePlayback !== null && typeof sentencePlayback !== 'boolean')
          throwIpcError('INVALID_PARAMS', 'Invalid speech preference');
        patch.conversationSentencePlayback = updateSentencePlaybackPreference(
          settings,
          botId,
          sentencePlayback,
        );
      }
      return companionVoicePreference(deps.updateSettings(patch), botId);
    });
  handle('preference', (_event, raw) => readPreference(raw));
  handle('global-preference', () => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    return globalVoicePreference(deps.getSettings());
  });
  handle('set-global-mode', (_event, rawMode) => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    const mode = rawMode === null ? null : normalizeVoiceCallMode(rawMode);
    if (mode === undefined) throwIpcError('INVALID_PARAMS', 'Invalid voice call mode');
    return globalVoicePreference(deps.updateSettings(updateGlobalVoiceMode(mode)));
  });
  handle('set-global-realtime-tier', (_event, rawTier, rawVoicePref) => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    const tier = rawTier === null ? null : normalizeRealtimeVoiceTier(rawTier);
    if (tier === undefined) throwIpcError('INVALID_PARAMS', 'Invalid realtime voice tier');
    let voicePref: ReturnType<typeof normalizeRealtimeVoiceTierVoicePreference> | null | undefined;
    if (rawVoicePref !== undefined) {
      if (rawVoicePref === null) {
        voicePref = null;
      } else {
        voicePref = normalizeRealtimeVoiceTierVoicePreference(rawVoicePref);
        if (voicePref === undefined) {
          throwIpcError('INVALID_PARAMS', 'Invalid realtime voice tier preference');
        }
      }
    }
    const settings = deps.getSettings();
    return globalVoicePreference(
      deps.updateSettings(
        reconcileRealtimeTierVoicePreference(
          settings,
          tier,
          voicePref,
          realtimeModels(catalogDeps()),
        ),
      ),
    );
  });
  handle('set-global-realtime', (_event, value) => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    const selection = value === null ? null : normalizeRealtimeVoiceSelection(value);
    if (selection === undefined) throwIpcError('INVALID_PARAMS', 'Invalid realtime selection');
    if (selection) resolveRealtimeConnection(catalogDeps(), selection);
    return globalVoicePreference(
      deps.updateSettings(updateGlobalRealtimePreference(deps.getSettings(), selection)),
    );
  });
  handle('set-global-speech', (_event, value, sentencePlayback) => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    let selection: ReturnType<typeof normalizeVoiceConversationSelection> | null | undefined;
    if (value !== undefined) {
      selection = value === null ? null : normalizeVoiceConversationSelection(value);
      if (selection === undefined) throwIpcError('INVALID_PARAMS', 'Invalid speech selection');
      if (selection?.speed !== undefined) resolveSpeechConnection(catalogDeps(), selection);
    }
    if (
      sentencePlayback !== undefined &&
      sentencePlayback !== null &&
      typeof sentencePlayback !== 'boolean'
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid speech preference');
    }
    return globalVoicePreference(
      deps.updateSettings(
        updateGlobalSpeechPreference(
          selection,
          sentencePlayback as boolean | null | undefined,
        ),
      ),
    );
  });
  handle('set-global-opening-greeting', (_event, enabled) => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    if (enabled !== null && typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid opening greeting preference');
    }
    return globalVoicePreference(deps.updateSettings(updateGlobalOpeningGreeting(enabled)));
  });
  handle('play-opening-greeting', (event, id) => {
    const callId = boundedString(id, 'callId', 64);
    if (remoteClient.ownsCall(event.sender.id, callId)) {
      return remoteClient.playOpeningGreeting(event.sender.id, callId);
    }
    return service.playOpeningGreeting(event.sender.id, callId);
  });
  handle('set-companion-override', (_event, rawBotId, rawOverride) =>
    preferenceBot(rawBotId, (botId) => {
      const override =
        rawOverride === null ? null : normalizeCompanionVoiceOverride(rawOverride);
      if (rawOverride !== null && rawOverride !== undefined && typeof rawOverride !== 'object') {
        throwIpcError('INVALID_PARAMS', 'Invalid companion voice override');
      }
      return companionVoicePreference(
        deps.updateSettings(
          updateCompanionVoiceOverride(deps.getSettings(), botId, override ?? null),
        ),
        botId,
      );
    }),
  );
  handle('effective-config', async (_event, rawBotId) => {
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    await waitForModelVisibilityMirror();
    if (isAppSessionBoundaryPending()) throw new Error('changing_account');
    const botId =
      rawBotId === undefined || rawBotId === null || rawBotId === ''
        ? undefined
        : await preferenceBot(rawBotId, (verified) => verified);
    return resolveEffectiveVoiceCallConfig({
      settings: deps.getSettings(),
      botId,
      realtimeModels: await prepareRealtimeModels(),
      speechModels: service.models(),
    });
  });
  handle('set-realtime-preference', (_event, raw, value) => preferenceBot(raw, botId => {
    const selection = value === null ? null : normalizeRealtimeVoiceSelection(value);
    if (selection === undefined) throwIpcError('INVALID_PARAMS', 'Invalid realtime selection');
    if (selection) resolveRealtimeConnection(catalogDeps(), selection);
    return companionVoicePreference(deps.updateSettings(
      updateRealtimeVoicePreference(deps.getSettings(), botId, selection),
    ), botId);
  }));
  handle('realtime-question', (event, id, pending) => {
    if (typeof pending !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid question state');
    const callId = boundedString(id, 'callId', 64);
    if (remoteClient.ownsCall(event.sender.id, callId)) {
      return remoteClient.setRealtimeQuestion(event.sender.id, callId, pending);
    }
    service.setRealtimeQuestion(event.sender.id, callId, pending);
  });
  handle('set-preference', (_event, raw, value, sentencePlayback) =>
    writePreference(raw, value, sentencePlayback),
  );
  settingsApi = {
    models: () => service.models(),
    voices: (raw) => {
      const selection = normalizeSpeechModelSelection(raw);
      if (!selection) throwIpcError('INVALID_PARAMS', 'Invalid speech model');
      return service.voices(selection!);
    },
    preference: readPreference,
    selfPreference: raw => preferenceBot(raw, botId => selfVoicePreference(deps.getSettings(), botId)),
    setPreference: writePreference,
  };
  for (const operation of ['start', 'start-playback'] as const) {
    handle(operation, async (event, raw) => {
      if (isAppSessionBoundaryPending()) throw new Error('changing_account');
      const value = requireObject(raw);
      if (operation === 'start' && value.wakeEpoch !== undefined) {
        if (typeof value.wakeEpoch !== 'number' || !Number.isSafeInteger(value.wakeEpoch))
          throwIpcError('INVALID_PARAMS', 'Invalid wake epoch');
        if (!getWakeWordService().isWakeResumeAuthorized(value.wakeEpoch))
          throwIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
      }
      const wakeWord =
        operation === 'start' && typeof value.wakeEpoch === 'number' ? getWakeWordService() : undefined;
      if (operation === 'start' && value.remote === true) {
        const deviceId = boundedString(value.deviceId, 'deviceId', 256).trim();
        if (isScopedPeer(deviceId)) throw new Error('remote_unsupported_host');
        const botId =
          value.botId === undefined || value.botId === ''
            ? undefined
            : boundedString(value.botId, 'botId', 256);
        const locale =
          value.locale === undefined || value.locale === ''
            ? undefined
            : boundedString(value.locale, 'locale', 64);
        observe(event);
        return remoteClient.start(event.sender.id, {
          remote: true,
          deviceId,
          callId: boundedString(value.callId, 'callId', 64),
          ...(botId ? { botId } : {}),
          sessionId: boundedString(value.sessionId, 'sessionId', 256),
          ...(locale ? { locale } : {}),
        });
      }
      const selection = value.mode === 'realtime' && operation === 'start'
        ? normalizeRealtimeVoiceSelection(value) : normalizeVoiceConversationSelection(value);
      if (!selection) throwIpcError('INVALID_PARAMS', 'Invalid speech selection');
      observe(event);
      const botId =
        value.botId === undefined || value.botId === ''
          ? undefined
          : boundedString(value.botId, 'botId', 256);
      const input = {
        ...selection,
        callId: boundedString(value.callId, 'callId', 64),
        ...(botId ? { botId } : {}),
        sessionId: boundedString(value.sessionId, 'sessionId', 256),
      };
      return operation === 'start'
        ? service.start(event.sender.id, input, {
            ...(wakeWord
              ? { isWakeAuthorized: () => wakeWord.isWakeResumeAuthorized(value.wakeEpoch as number) }
              : {}),
          })
        : service.startPlayback(event.sender.id, input, value.messageId === undefined
          ? undefined : boundedString(value.messageId, 'messageId', 256));
    });
  }
  ipcMain.on('voice-conversation:audio', (event, raw: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, 'voice-conversation:audio')) return;
    try {
      const value = requireObject(raw);
      if (
        !(value.pcm instanceof ArrayBuffer) ||
        !value.pcm.byteLength ||
        value.pcm.byteLength > 16_000 ||
        value.pcm.byteLength % 2
      )
        return;
      if (
        value.inputGeneration !== undefined &&
        (typeof value.inputGeneration !== 'number' ||
          !Number.isSafeInteger(value.inputGeneration) ||
          value.inputGeneration < 0)
      )
        return;
      const callId = boundedString(value.callId, 'callId', 64);
      if (remoteClient.ownsCall(event.sender.id, callId)) {
        remoteClient.audio(event.sender.id, callId, value.pcm, value.inputGeneration);
        return;
      }
      service.audio(
        event.sender.id,
        callId,
        value.pcm,
        undefined,
        value.inputGeneration,
      );
    } catch {
    }
  });
  handle('promote-turn', (event, id, inputId) => service.promoteTurn(event.sender.id, boundedString(id, 'callId', 64), boundedString(inputId, 'inputId', 128)));
  handle('submit-turn', (event, id, inputId, text, forceHandoff) => {
    if (typeof forceHandoff !== 'boolean') throw new Error('invalid_handoff');
    const callId = boundedString(id, 'callId', 64);
    const turnId = boundedString(inputId, 'inputId', 128);
    const utterance = boundedString(text, 'text', 32000);
    if (remoteClient.ownsCall(event.sender.id, callId)) {
      return remoteClient.submitTurn(event.sender.id, callId, turnId, utterance);
    }
    return service.submitTurn(event.sender.id, callId, turnId, utterance, forceHandoff);
  });
  handle('finish-utterance', (event, id) => {
    const callId = boundedString(id, 'callId', 64);
    if (remoteClient.ownsCall(event.sender.id, callId)) {
      return remoteClient.finishUtterance(event.sender.id, callId);
    }
    return service.finishUtterance(event.sender.id, callId);
  });
  handle('classify-exit', (event, id, utteranceId, inputGeneration) => {
    if (
      typeof inputGeneration !== 'number' ||
      !Number.isSafeInteger(inputGeneration) ||
      inputGeneration < 0
    )
      throwIpcError('INVALID_PARAMS', 'Invalid input generation');
    return service.classifyExit(
      event.sender.id,
      boundedString(id, 'callId', 64),
      boundedString(utteranceId, 'utteranceId', 128),
      inputGeneration,
    );
  });
  handle('set-input-muted', (event, id, muted) => {
    if (typeof muted !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid microphone state');
    if (!muted && isAppSessionBoundaryPending()) throw new Error('changing_account');
    const callId = boundedString(id, 'callId', 64);
    if (remoteClient.ownsCall(event.sender.id, callId)) {
      return remoteClient.setInputMuted(event.sender.id, callId, muted);
    }
    return service.setInputMuted(event.sender.id, callId, muted);
  });
  handle('set-call-sleeping', (event, id, sleeping, rawWakeEpoch) => {
    if (typeof sleeping !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid sleep state');
    if (!sleeping && isAppSessionBoundaryPending()) throw new Error('changing_account');
    const callId = boundedString(id, 'callId', 64);
    if (remoteClient.ownsCall(event.sender.id, callId)) throw new Error('unsupported_host');
    if (rawWakeEpoch !== undefined && (typeof rawWakeEpoch !== 'number' || !Number.isSafeInteger(rawWakeEpoch)))
      throwIpcError('INVALID_PARAMS', 'Invalid wake epoch');
    const wakeWord = rawWakeEpoch !== undefined ? getWakeWordService() : undefined;
    if (wakeWord && !wakeWord.isWakeResumeAuthorized(rawWakeEpoch!))
      throwIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
    return service.setCallSleeping(
      event.sender.id,
      callId,
      sleeping,
      wakeWord ? () => wakeWord.isWakeResumeAuthorized(rawWakeEpoch!) : undefined,
    );
  });
  handle('call-status', (event) => {
    observe(event);
    return voiceCallCoordinator.subscribe(event.sender.id);
  });
  handle('call-command', (event, raw) => {
    observe(event);
    const command = readVoiceCallCommand(raw);
    if (
      (command.type === 'resume' || command.type === 'start' || command.type === 'end') &&
      command.wakeEpoch !== undefined &&
      !getWakeWordService().isWakeResumeAuthorized(command.wakeEpoch)
    )
      return { ok: false };
    return { ok: voiceCallCoordinator.command(command) };
  });
  ipcMain.on('voice-conversation:call-publish', (event, raw: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, 'voice-conversation:call-publish')) return;
    try {
      observe(event);
      const update = readVoiceCallStatusUpdate(raw);
      if (update) voiceCallCoordinator.publish(event.sender.id, update);
    } catch {
      log.warn('IPC operation failed', { operation: 'call-publish' });
    }
  });
  handle('end', async (event, id, rawWakeEpoch) => {
    const callId = boundedString(id, 'callId', 64);
    if (rawWakeEpoch !== undefined) {
      if (typeof rawWakeEpoch !== 'number' || !Number.isSafeInteger(rawWakeEpoch))
        throwIpcError('INVALID_PARAMS', 'Invalid wake epoch');
      if (!getWakeWordService().isWakeResumeAuthorized(rawWakeEpoch))
        throwIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
    }
    await Promise.all([
      service.end(event.sender.id, callId),
      remoteClient.end(event.sender.id, callId),
    ]);
  });
  handle('interrupt', (event, id, raw, throughResponse) => {
    if (throughResponse !== undefined && (typeof throughResponse !== 'number' || !Number.isSafeInteger(throughResponse) || throughResponse < 0 || throughResponse > 2_000))
      throwIpcError('INVALID_PARAMS', 'Invalid response position');
    let position;
    if (raw !== undefined) {
      const value = requireObject(raw);
      if (typeof value.playedMs !== 'number' || !Number.isFinite(value.playedMs) || value.playedMs < 0 || value.playedMs > 3_600_000)
        throwIpcError('INVALID_PARAMS', 'Invalid playback position');
      position = { itemId: boundedString(value.itemId, 'itemId', 128), playedMs: value.playedMs };
    }
    const callId = boundedString(id, 'callId', 64);
    if (remoteClient.ownsCall(event.sender.id, callId)) {
      return remoteClient.interrupt(
        event.sender.id,
        callId,
        position,
        throughResponse as number | undefined,
      );
    }
    service.interrupt(event.sender.id, callId, position, throughResponse as number | undefined);
  });
  handle('speak', (event, raw) => {
    const value = requireObject(raw);
    if (value.streaming !== undefined && typeof value.streaming !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid speech state');
    return service.speak(
      event.sender.id,
      boundedString(value.callId, 'callId', 64),
      boundedString(value.requestId, 'requestId', 128),
      boundedString(value.text, 'text', 4_096),
      value.streaming === true,
    );
  });
  handle('read-speech', (event, id, requestId) => {
    const callId = boundedString(id, 'callId', 64);
    const reqId = boundedString(requestId, 'requestId', 128);
    if (remoteClient.ownsCall(event.sender.id, callId)) {
      return remoteClient.readSpeech(event.sender.id, callId, reqId);
    }
    return service.readSpeech(event.sender.id, callId, reqId);
  });
  if (
    process.env.XDT_ISOLATED === '1' &&
    process.env.CINDY_VOICE_BENCHMARK_IPC === '1' &&
    process.defaultApp
  ) {
    handle('benchmark-run', async (_event, raw) => {
      const electron = await import('electron');
      if (electron.app?.isPackaged !== false) throw new Error('dev_only');
      const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const defaultVoice =
        typeof value.voice === 'string' && value.voice.trim() ? value.voice.trim() : 'cedar';
      const parseModelSpec = (
        entry: unknown,
      ): { modelId: string; voice: string; label?: string } | null => {
        if (typeof entry === 'string') {
          const trimmed = entry.trim();
          if (!trimmed) return null;
          const atIdx = trimmed.lastIndexOf('@');
          if (atIdx > 0 && atIdx < trimmed.length - 1) {
            return {
              modelId: trimmed.slice(0, atIdx).trim(),
              voice: trimmed.slice(atIdx + 1).trim(),
            };
          }
          return { modelId: trimmed, voice: defaultVoice };
        }
        if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          const modelId = typeof obj.modelId === 'string' ? obj.modelId.trim() : '';
          if (!modelId) return null;
          const voice =
            typeof obj.voice === 'string' && obj.voice.trim() ? obj.voice.trim() : defaultVoice;
          const label =
            typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
          return { modelId, voice, ...(label ? { label } : {}) };
        }
        return null;
      };
      const rawModels = Array.isArray(value.models)
        ? value.models.map(parseModelSpec).filter((m): m is NonNullable<typeof m> => m !== null)
        : [];
      const catalogXdModels: Array<{ modelId: string; voice: string; label?: string }> =
        realtimeModels(catalogDeps())
          .filter((model) => model.providerId === 'xd')
          .map((model) => ({
            modelId: model.id,
            voice: model.realtimeVoice?.defaultVoiceId || defaultVoice,
          }));
      const models: Array<{ modelId: string; voice: string; label?: string }> = rawModels.length
        ? rawModels
        : catalogXdModels.length
          ? catalogXdModels
          : [
              { modelId: 'cindy/realtime', voice: defaultVoice },
              { modelId: 'cindy/realtime-pro', voice: defaultVoice },
            ];
      const targetKind = value.targetKind === 'session' ? 'session' : 'companion';
      const scenarioIds = Array.isArray(value.scenarioIds)
        ? value.scenarioIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined;
      const split =
        value.split === 'core' || value.split === 'held-out' ? value.split : 'all';
      const runs =
        typeof value.runs === 'number' && Number.isFinite(value.runs)
          ? Math.max(1, Math.min(10, Math.floor(value.runs)))
          : 1;
      const probeProtocol = value.probeProtocol === true;
      const audioVad =
        value.audioVad === true
          ? true
          : value.audioVad && typeof value.audioVad === 'object'
            ? {
                pauseCasesMs: Array.isArray((value.audioVad as Record<string, unknown>).pauseCasesMs)
                  ? ((value.audioVad as Record<string, unknown>).pauseCasesMs as unknown[]).filter(
                      (n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 100 && n <= 10_000,
                    )
                  : undefined,
              }
            : undefined;

      const resolveBenchmarkGatewayConnection = (modelId: string): RealtimeConnection => {
        const cDeps = catalogDeps();
        try {
          return resolveRealtimeConnection(cDeps, {
            providerId: 'xd',
            modelId,
            protocol: 'openai-realtime',
          });
        } catch (err) {
          if (
            !/^cindy\/[A-Za-z0-9._:-]{1,96}$/.test(modelId) ||
            !cDeps.gatewayAllowed ||
            cDeps.disabled('xd', modelId)
          ) {
            throw err;
          }
          const gw = cDeps.gatewayConnection();
          const apiKey = gw.apiKey.trim();
          if (!apiKey || !gw.baseUrl) throw err;
          const base = new URL(gw.baseUrl);
          if (
            !['https:', 'http:'].includes(base.protocol) ||
            base.username ||
            base.password ||
            base.search ||
            base.hash
          ) {
            throw err;
          }
          if (base.protocol === 'http:' && !isLoopbackProviderUrl(gw.baseUrl)) {
            throw err;
          }
          const trimmedPath = base.pathname.replace(/\/+$/, '');
          base.pathname = trimmedPath.endsWith('/v1') ? trimmedPath : `${trimmedPath}/v1`;
          return {
            url: realtimeSocketUrl(base, modelId, 'openai-realtime'),
            headers: realtimeHeaders(apiKey),
            protocol: 'openai-realtime',
            diagnostics: {
              provider: 'xd',
              requestedModel: 'custom',
              credentialSource: 'gateway',
            },
          };
        }
      };

      return runVoiceConductorBenchmark({
        mode: 'cdp',
        targetKind,
        scenarioIds,
        split,
        runs,
        probeProtocol,
        audioVad,
        models: models.map((spec) => ({
          modelId: spec.modelId,
          ...(spec.label ? { label: spec.label } : {}),
          voice: spec.voice,
          resolveConnection: () => resolveBenchmarkGatewayConnection(spec.modelId),
        })),
      });
    });
  }
  return {
    canSuspendForDictation: () =>
      remoteClient.isBusy()
        ? remoteClient.canSuspendForDictation()
        : service.canSuspendForDictation(),
    suspendForDictation: () =>
      remoteClient.isBusy() ? remoteClient.suspendForDictation() : service.suspendForDictation(),
    resumeFromDictation: async () => {
      await Promise.all([service.resumeFromDictation(), remoteClient.resumeFromDictation()]);
    },
  };
}
