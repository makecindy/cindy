import {
  DL_VOICE_CALL_EVENT_CHANNEL,
  parseRemoteVoiceCallRequest,
  REMOTE_VOICE_CALL_AUDIO_MAX_BYTES,
  REMOTE_VOICE_CALL_IDLE_TIMEOUT_MS,
  remoteVoiceExitIntent,
  type RemoteVoiceCallCompanionOverride,
  type RemoteVoiceCallMode,
  type RemoteVoiceCallModelOption,
  type RemoteVoiceCallOpeningGreetingResult,
  type RemoteVoiceCallProbeResult,
  type RemoteVoiceCallPushPayload,
  type RemoteVoiceCallSelection,
  type RemoteVoiceCallSetMutedResult,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallSpeechModelOption,
  type RemoteVoiceCallSpeechSelection,
  type RemoteVoiceCallStartResult,
  type RemoteVoiceCallVoicesResult,
  type RemoteVoiceCallWireEvent,
} from '@cindy/device-link';
import type { VoiceCallRecord } from '@cindy/maker-core';
import {
  normalizeRealtimeVoiceSelection,
  realtimeSystemVoices,
  type RealtimeVoiceModel,
  type RealtimeVoiceSelection,
  type RealtimeVoiceTier,
  type RealtimeVoiceTierVoicePreference,
} from '../../shared/realtimeVoice.js';
import {
  DEFAULT_VOICE_CALL_OPENING_GREETING,
  normalizeCompanionVoiceOverride,
  normalizeVoiceConversationSelection,
  speechSpeedRange,
  voiceModelKey,
  type CompanionVoiceOverride,
  type EffectiveVoiceCallConfig,
  type GlobalVoiceConversationPreference,
  type VoiceCallMode,
  type VoiceConversationEvent,
  type VoiceConversationModel,
  type VoiceConversationPreference,
  type VoiceConversationSelection,
} from '../../shared/voiceConversation.js';
import {
  gatewayReferenceSpeechVoices,
  referenceSpeechVoices,
} from '../../shared/speechVoices.js';
import { completeSpeechPrefix, speechChunks, streamingSpeechText } from '../../shared/speechTextBuffer.js';
import type { VoiceInputSettings } from '../../shared/voiceInputData.js';
import {
  companionVoiceOverride,
  globalVoicePreference,
  resolveEffectiveVoiceCallConfig,
  resolveSavedRealtimeSelection,
} from './preferences.js';
import type { Logger } from '../logger.js';
import type { VoiceCallSender, VoiceConversationService } from './service.js';

const DOWNLINK_PCM_COALESCE_BYTES = 4_800;
const DOWNLINK_SAMPLE_RATE = 24_000;

function supportsRemoteSpeech(model: VoiceConversationModel): boolean {
  return model.outputFormat !== 'mp3';
}

export type RemoteVoiceCallPushSender = (
  channel: typeof DL_VOICE_CALL_EVENT_CHANNEL,
  payload: RemoteVoiceCallPushPayload,
) => void;

type ActivePump = { cancelled: boolean; responseSequence?: number };

type SpeechQueueItem = {
  requestId: string;
  text: string;
  streaming: boolean;
  turnId: string;
  offset: number;
  bestEffort?: boolean;
};

type ActiveSpeechState = {
  epoch: number;
  interruptSeq: number;
  requestSeq: number;
  activeInputId: string | null;
  queuedTextByTurnId: Map<string, string>;
  completedTurns: Set<string>;
  deferredTurns: Set<string>;
  latestRecord: VoiceCallRecord | null;
  questionPending: boolean;
  queue: SpeechQueueItem[];
  draining: boolean;
  speaking: boolean;
  hasDispatchedAudio: boolean;
};

type ActiveRemoteCall = {
  controllerDeviceId: string;
  sender: string;
  callId: string;
  mode: VoiceCallMode;
  sentencePlayback: boolean;
  sendPush: RemoteVoiceCallPushSender;
  watchdog: ReturnType<typeof setTimeout>;
  pumps: Set<ActivePump>;
  reply?: { segments: string[]; next: number; busy: boolean };
  preview?: true;
  speech?: ActiveSpeechState;
};

export type RemoteVoiceCallGlobalSettingsPatch = {
  mode?: VoiceCallMode | null;
  realtimeTier?: RealtimeVoiceTier | null;
  realtimeTierVoice?: RealtimeVoiceTierVoicePreference | null;
  realtimeSelection?: RealtimeVoiceSelection | null;
  speechSelection?: VoiceConversationSelection | null;
  sentencePlayback?: boolean | null;
  openingGreeting?: boolean | null;
  playInteractionSound?: boolean;
};

export type RemoteVoiceCallBridgeDeps = {
  service: VoiceConversationService;
  supportsReplyPlayback?: boolean;
  assertCompanion(botId: string, sessionId: string): Promise<void>;
  assertSession?(sessionId: string, allowProviderShare?: boolean): Promise<void>;
  assertCompanionBot?(botId: string): Promise<void>;
  isChangingAccount(): boolean;
  readPreference(botId: string): VoiceConversationPreference;
  readSettings?(): VoiceInputSettings;
  writeRealtimePreference?(
    botId: string,
    selection: RealtimeVoiceSelection | null,
  ): Promise<VoiceConversationPreference>;
  writeGlobalSettings?(
    patch: RemoteVoiceCallGlobalSettingsPatch,
  ): Promise<GlobalVoiceConversationPreference>;
  writeCompanionOverride?(
    botId: string,
    override: CompanionVoiceOverride | null,
  ): Promise<VoiceConversationPreference>;
  waitForCatalogReady?(): Promise<void>;
  realtimeModels(): RealtimeVoiceModel[];
  prepareRealtimeModels?(): Promise<RealtimeVoiceModel[]>;
  prepareRealtimeGuide?(modelId: string): Promise<void>;
  speechModels?(): VoiceConversationModel[];
  idleTimeoutMs?: number;
  log?: Pick<Logger, 'debug' | 'info' | 'warn'>;
};

function relayRealtimeProtocol(protocol: RealtimeVoiceSelection['protocol']) {
  return protocol === 'openai-live' ? 'openai-realtime' : protocol;
}

function toRemoteModelOption(model: RealtimeVoiceModel): RemoteVoiceCallModelOption {
  const protocol = model.protocol ?? 'openai-realtime';
  const systemVoices = model.providerId === 'xd'
    ? (model.realtimeVoice?.voices ?? []).map(v => ({ id: v.id, name: v.name }))
    : model.systemVoices && model.systemVoices.length > 0
      ? model.systemVoices.map((v) => ({ id: v.id, name: v.name }))
      : realtimeSystemVoices(protocol, model.id).map((v) => ({ id: v.id, name: v.name }));
  return {
    id: model.id,
    name: model.name,
    providerId: model.providerId,
    providerName: model.providerName,
    ...(model.agent ? { agent: model.agent } : {}),
    ...(model.protocol ? { protocol: relayRealtimeProtocol(model.protocol) } : {}),
    protocolLocked: model.protocolLocked,
    ...(model.pickerVisible !== undefined ? { pickerVisible: model.pickerVisible } : {}),
    ...(model.recommendedTier ? { recommendedTier: model.recommendedTier } : {}),
    systemVoices,
    ...(model.providerId === 'xd' ? {
      realtimeVoice: model.realtimeVoice ? {
        defaultVoiceId: model.realtimeVoice.defaultVoiceId,
        ...(model.realtimeVoice.speed ? { speed: model.realtimeVoice.speed } : {}),
      } : null,
    } : {}),
    ...(model.estimatedPerMinute
      ? {
          estimatedPerMinute: {
            currency: model.estimatedPerMinute.currency,
            min: model.estimatedPerMinute.min,
            max: model.estimatedPerMinute.max,
            rangeLabel: model.estimatedPerMinute.rangeLabel,
            source: model.estimatedPerMinute.source,
          },
        }
      : {}),
  };
}

function toRemoteSpeechModelOption(
  model: VoiceConversationModel,
): RemoteVoiceCallSpeechModelOption {
  const providerId = model.providerId ?? 'xd';
  const protocol = model.protocol ?? (providerId === 'xd' ? 'openai' : undefined);
  const refs =
    providerId === 'xd'
      ? gatewayReferenceSpeechVoices(model.id).map((v) => ({ id: v.id, name: v.name }))
      : referenceSpeechVoices(model.id, protocol).map((id) => ({ id, name: id }));
  const range = speechSpeedRange(model.id, protocol, model.speedRange);
  return {
    id: model.id,
    name: model.name,
    providerId,
    providerName: model.providerName ?? (providerId === 'xd' ? 'Cindy AI' : providerId),
    ...(model.agent ? { agent: model.agent } : {}),
    ...(model.protocol ? { protocol: model.protocol } : {}),
    protocolLocked: Boolean(model.protocolLocked || providerId === 'xd'),
    ...(model.pickerVisible !== undefined ? { pickerVisible: model.pickerVisible } : {}),
    ...(model.defaultVoice ? { defaultVoice: model.defaultVoice } : {}),
    speedRange: range ? { min: range.min, max: range.max } : null,
    ...(refs.length ? { voices: refs } : {}),
  };
}

function toRemoteSelection(
  selection: RealtimeVoiceSelection | undefined | null,
): RemoteVoiceCallSelection | null {
  if (!selection) return null;
  return {
    mode: 'realtime',
    providerId: selection.providerId,
    ...(selection.agent ? { agent: selection.agent } : {}),
    modelId: selection.modelId,
    voice: selection.voice,
    protocol: relayRealtimeProtocol(selection.protocol),
    ...(selection.speed !== undefined ? { speed: selection.speed } : {}),
  };
}

function toRemoteSpeechSelection(
  selection: VoiceConversationSelection | undefined | null,
): RemoteVoiceCallSpeechSelection | null {
  if (!selection) return null;
  return {
    mode: 'speech',
    ...(selection.providerId ? { providerId: selection.providerId } : {}),
    ...(selection.agent ? { agent: selection.agent } : {}),
    modelId: selection.modelId,
    ...(selection.protocol ? { protocol: selection.protocol } : {}),
    voice: selection.voice,
    ...(selection.speed !== undefined ? { speed: selection.speed } : {}),
  };
}

function toRemoteCompanionOverride(
  override: CompanionVoiceOverride | undefined | null,
): RemoteVoiceCallCompanionOverride | null {
  if (!override) return null;
  return {
    ...(override.mode ? { mode: override.mode } : {}),
    ...(override.realtimeVoice ? { realtimeVoice: override.realtimeVoice } : {}),
    ...(override.realtimeProtocol ? { realtimeProtocol: relayRealtimeProtocol(override.realtimeProtocol) } : {}),
    ...(override.realtimeModelKey ? { realtimeModelKey: override.realtimeModelKey } : {}),
    ...(override.speechVoice ? { speechVoice: override.speechVoice } : {}),
    ...(override.speechModelKey ? { speechModelKey: override.speechModelKey } : {}),
    ...(override.speechProtocol ? { speechProtocol: override.speechProtocol } : {}),
  };
}

export function resolveRemoteRealtimeSelection(
  preference: VoiceConversationPreference,
  models: readonly RealtimeVoiceModel[],
): { selection: RealtimeVoiceSelection; modelName: string } | null {
  if (preference.realtimeSelection) {
    const saved = resolveSavedRealtimeSelection(preference.realtimeSelection, models);
    if (!saved) return null;
    const matched = models.find((m) => voiceModelKey(m) === voiceModelKey(saved));
    return matched ? { selection: saved, modelName: matched.name } : null;
  }
  const defaults = models.filter((m) => m.protocol !== 'openai-live');
  const gatewayDefault = defaults.find(
    (m) => m.providerId === 'xd' && m.pickerVisible !== false && m.protocol !== undefined,
  );
  const candidate =
    gatewayDefault ??
    defaults.find((m) => m.pickerVisible !== false && m.protocol !== undefined);
  if (!candidate) return null;
  const protocol = candidate.protocol ?? 'openai-realtime';
  const voice =
    candidate.providerId === 'xd' ? candidate.realtimeVoice?.defaultVoiceId ?? ''
      : candidate.systemVoices?.[0]?.id ?? realtimeSystemVoices(protocol, candidate.id)[0]?.id ?? 'alloy';
  return {
    selection: {
      mode: 'realtime',
      providerId: candidate.providerId,
      ...(candidate.agent ? { agent: candidate.agent } : {}),
      modelId: candidate.id,
      protocol,
      voice,
    },
    modelName: candidate.name,
  };
}

export class RemoteVoiceCallBridge {
  private active: ActiveRemoteCall | null = null;
  private readonly idleTimeoutMs: number;

  constructor(private readonly deps: RemoteVoiceCallBridgeDeps) {
    this.idleTimeoutMs = deps.idleTimeoutMs ?? REMOTE_VOICE_CALL_IDLE_TIMEOUT_MS;
  }

  private remoteSender(deviceId: string): string {
    return `remote:${deviceId}`;
  }

  private cancelPumps(call: ActiveRemoteCall, throughResponse?: number): void {
    for (const pump of call.pumps) {
      if (throughResponse !== undefined &&
        (pump.responseSequence === undefined || pump.responseSequence > throughResponse)) continue;
      pump.cancelled = true;
      call.pumps.delete(pump);
    }
  }

  private armWatchdog(call: ActiveRemoteCall): void {
    clearTimeout(call.watchdog);
    call.watchdog = setTimeout(() => {
      if (this.active !== call) return;
      this.deps.log?.warn('remote voice call idle timeout; ending call', {
        callId: call.callId,
      });
      void this.endActive(call);
    }, this.idleTimeoutMs);
  }

  private clearActive(call: ActiveRemoteCall): void {
    if (this.active !== call) return;
    clearTimeout(call.watchdog);
    this.cancelPumps(call);
    if (call.speech) {
      call.speech.epoch += 1;
      call.speech.queue.length = 0;
      call.speech.speaking = false;
    }
    this.active = null;
  }

  private async endActive(call: ActiveRemoteCall): Promise<void> {
    this.clearActive(call);
    if (call.preview) this.deps.service.stopPreview(call.sender, call.callId);
    else await this.deps.service.end(call.sender, call.callId);
  }

  private interruptSpeech(call: ActiveRemoteCall, notify: 'if-playing' | 'always' | 'never'): void {
    const speech = call.speech;
    if (!speech) return;
    speech.epoch += 1;
    speech.queue.length = 0;
    speech.deferredTurns.clear();
    speech.queuedTextByTurnId.clear();
    speech.activeInputId = null;
    for (const turn of speech.latestRecord?.turns ?? []) {
      if (turn.role === 'assistant' && turn.id.endsWith(':result') && turn.complete === false) {
        speech.completedTurns.add(turn.id);
      }
    }
    speech.latestRecord = null;
    const shouldNotifyMobile = speech.speaking || speech.hasDispatchedAudio;
    speech.speaking = false;
    speech.hasDispatchedAudio = false;
    this.cancelPumps(call);
    try {
      this.deps.service.interrupt(call.sender, call.callId);
    } catch {
    }
    if (notify === 'always' || (notify === 'if-playing' && shouldNotifyMobile)) {
      this.notifySpeechInterrupted(call, speech);
    }
  }

  private notifySpeechInterrupted(call: ActiveRemoteCall, speech: ActiveSpeechState): void {
    this.pushWireEvent(call, {
      type: 'realtime-interrupt',
      throughResponse: ++speech.interruptSeq,
    });
  }

  private settleSpeechInput(call: ActiveRemoteCall, inputId: string, cancelPlayback = false): void {
    const speech = call.speech;
    if (this.active !== call || speech?.activeInputId !== inputId) return;
    if (cancelPlayback) {
      this.interruptSpeech(call, 'always');
      return;
    }
    speech.activeInputId = null;
    if (!speech.hasDispatchedAudio) this.notifySpeechInterrupted(call, speech);
  }

  private pushWireEvent(
    call: ActiveRemoteCall,
    wireEvent: RemoteVoiceCallWireEvent,
    inputGeneration?: number,
  ): void {
    try {
      call.sendPush(DL_VOICE_CALL_EVENT_CHANNEL, {
        callId: call.callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: wireEvent,
      });
    } catch {
    }
  }

  private readSpeechModels(): VoiceConversationModel[] {
    return this.deps.speechModels?.() ?? this.deps.service.models?.() ?? [];
  }

  private requireRemoteSpeechFormat(selection: Pick<VoiceConversationSelection, 'providerId' | 'agent' | 'modelId'>): void {
    const model = this.readSpeechModels().find((item) => voiceModelKey(item) === voiceModelKey(selection));
    if (model && !supportsRemoteSpeech(model)) throw new Error('model_unavailable');
  }

  private resolveCallConfig(botId?: string): EffectiveVoiceCallConfig {
    const rtModels = this.deps.realtimeModels();
    const spModels = this.readSpeechModels().filter(supportsRemoteSpeech);
    if (this.deps.readSettings) {
      return resolveEffectiveVoiceCallConfig({
        settings: this.deps.readSettings(),
        botId,
        realtimeModels: rtModels,
        speechModels: spModels,
      });
    }
    const pref = botId
      ? this.deps.readPreference(botId)
      : { selection: null, customized: false, sentencePlayback: true };
    const resolved = resolveRemoteRealtimeSelection(pref, rtModels);
    return {
      mode: 'realtime',
      modeExplicit: false,
      modeAutoFallback: false,
      selection: resolved?.selection ?? null,
      speechSelection: null,
      realtimeSelection: resolved?.selection ?? null,
      voiceOverrideFallback: false,
      ...(resolved?.modelName ? { modelName: resolved.modelName } : {}),
      sentencePlayback: pref.sentencePlayback ?? true,
      openingGreeting: DEFAULT_VOICE_CALL_OPENING_GREETING,
    };
  }

  private buildSettingsResult(botId?: string): RemoteVoiceCallSettingsResult {
    const rtModels = this.deps.realtimeModels();
    const spModels = this.readSpeechModels().filter(supportsRemoteSpeech);
    if (!this.deps.readSettings) {
      const pref = botId
        ? this.deps.readPreference(botId)
        : { selection: null, customized: false, sentencePlayback: true };
      const resolved = resolveRemoteRealtimeSelection(
        { ...pref, realtimeSelection: undefined },
        rtModels,
      );
      return {
        models: rtModels.map(toRemoteModelOption),
        selection: toRemoteSelection(pref.realtimeSelection),
        previousSelection: toRemoteSelection(pref.previousRealtimeSelection),
        resolvedDefault: toRemoteSelection(resolved?.selection),
      };
    }

    const settings = this.deps.readSettings();
    const globalPref = globalVoicePreference(settings);
    const companionPref = botId ? this.deps.readPreference(botId) : null;
    const override = botId ? companionVoiceOverride(settings, botId) : undefined;

    const defaultConfig = resolveEffectiveVoiceCallConfig({
      settings: {
        ...settings,
        voiceCallMode: undefined,
        defaultRealtimeTier: undefined,
        realtimeTierVoicePreferences: undefined,
        defaultRealtimeSelection: undefined,
        conversationSelection: undefined,
        companionVoiceOverrides: undefined,
        realtimeSelections: undefined,
        conversationSelections: undefined,
      },
      realtimeModels: rtModels,
      speechModels: spModels,
    });
    const effective = resolveEffectiveVoiceCallConfig({
      settings,
      botId,
      realtimeModels: rtModels,
      speechModels: spModels,
    });

    const savedRealtime = companionPref?.realtimeSelection ?? globalPref.realtimeSelection;
    const listed = (selection: RealtimeVoiceSelection | null | undefined) =>
      selection?.providerId !== 'xd' || rtModels.some(model => voiceModelKey(model) === voiceModelKey(selection))
        ? selection : null;
    const globalEffective = botId ? resolveEffectiveVoiceCallConfig({
      settings, realtimeModels: rtModels, speechModels: spModels,
    }) : effective;
    const activeTierDefault = globalPref.realtimeSelection
      ? defaultConfig.realtimeSelection
      : globalEffective.realtimeSelection;
    const previousRealtime = botId
      ? (companionPref?.previousRealtimeSelection ?? globalPref.previousRealtimeSelection)
      : globalPref.previousRealtimeSelection;
    return {
      models: rtModels.map(toRemoteModelOption),
      selection: toRemoteSelection(listed(resolveSavedRealtimeSelection(savedRealtime, rtModels))),
      previousSelection: toRemoteSelection(
        resolveSavedRealtimeSelection(previousRealtime, rtModels),
      ),
      resolvedDefault: toRemoteSelection(savedRealtime && !listed(savedRealtime) ? null : activeTierDefault),
      speechModels: spModels.map(toRemoteSpeechModelOption),
      globalMode: globalEffective.mode,
      globalModeCustomized: globalPref.modeCustomized,
      globalRealtimeTier: globalPref.realtimeTier ?? 'standard',
      globalRealtimeTierCustomized: Boolean(globalPref.realtimeTierCustomized),
      ...(globalPref.realtimeTierVoicePreferences
        ? { globalRealtimeTierVoicePreferences: globalPref.realtimeTierVoicePreferences }
        : {}),
      globalRealtimeSelection: toRemoteSelection(listed(
        globalPref.realtimeSelection
          ? resolveSavedRealtimeSelection(globalPref.realtimeSelection, rtModels)
          : (botId ? globalEffective.realtimeSelection : null),
      )),
      globalSpeechSelection: toRemoteSpeechSelection(globalPref.speechSelection),
      resolvedSpeechDefault: toRemoteSpeechSelection(defaultConfig.speechSelection),
      sentencePlayback: globalPref.sentencePlayback,
      sentencePlaybackCustomized: globalPref.sentencePlaybackCustomized,
      openingGreeting: globalPref.openingGreeting,
      openingGreetingCustomized: globalPref.openingGreetingCustomized,
      playInteractionSound: settings.playInteractionSound !== false,
      ...(botId ? { companionOverride: toRemoteCompanionOverride(override) } : {}),
      effectiveMode: effective.mode,
      voiceOverrideFallback: effective.voiceOverrideFallback,
      voicePreview: true,
    };
  }

  handleServiceEvent(sender: VoiceCallSender, event: VoiceConversationEvent): void {
    if (typeof sender !== 'string') return;
    const call = this.active;
    if (!call || call.sender !== sender || call.callId !== event.callId) return;
    const inner = event.event;
    if (
      inner.type === 'dictation-suspended' ||
      inner.type === 'realtime-request-rejected' ||
      inner.type === 'realtime-idle-ended' ||
      inner.type === 'realtime-reconnect-audio-lost'
    ) {
      return;
    }

    if (call.mode === 'speech') {
      this.handleSpeechServiceEvent(call, event);
      return;
    }

    if (inner.type === 'realtime-model') {
      this.pushWireEvent(
        call,
        { type: 'realtime-model', ...(inner.serverModel ? { serverModel: inner.serverModel } : {}) },
        event.inputGeneration,
      );
      return;
    }

    if (inner.type === 'realtime-audio') {
      const sequence = this.deps.service.realtimeOutputSequence(call.sender, event.callId, inner.itemId);
      void this.pumpAudioStream(call, event.callId, inner.itemId, DOWNLINK_SAMPLE_RATE, sequence);
      return;
    }
    if (inner.type === 'realtime-interrupt') {
      this.cancelPumps(call, inner.throughResponse);
    } else if (inner.type === 'realtime-reconnecting' || inner.type === 'ended') {
      this.cancelPumps(call);
    }
    const wireEvent = inner as RemoteVoiceCallWireEvent;
    this.pushWireEvent(call, wireEvent, event.inputGeneration);
    if (inner.type === 'ended') {
      this.clearActive(call);
    }
  }

  private handleSpeechServiceEvent(call: ActiveRemoteCall, event: VoiceConversationEvent): void {
    const inner = event.event;
    const speech = call.speech;
    if (!speech) return;

    if (inner.type === 'ended') {
      this.pushWireEvent(call, { type: 'ended' }, event.inputGeneration);
      this.clearActive(call);
      return;
    }

    if (inner.type === 'draft' || inner.type === 'speaker-filtered' || inner.type === 'error') {
      this.pushWireEvent(call, inner as RemoteVoiceCallWireEvent, event.inputGeneration);
      return;
    }

    if (inner.type === 'utterance') {
      this.pushWireEvent(call, inner, event.inputGeneration);
      const text = inner.text.trim();
      if (!text || speech.questionPending) return;
      this.interruptSpeech(call, 'if-playing');
      if (remoteVoiceExitIntent(text)) return;
      speech.activeInputId = inner.id;
      this.pushWireEvent(call, { type: 'realtime-thinking' }, event.inputGeneration);
      void this.deps.service
        .submitTurn(call.sender, call.callId, inner.id, text, false)
        .then((accepted) => {
          if (!accepted) this.settleSpeechInput(call, inner.id);
        }, () => {
          if (this.active === call && speech.activeInputId === inner.id) {
            this.pushWireEvent(call, { type: 'error', text: 'send' }, event.inputGeneration);
          }
        });
      return;
    }

    if (inner.type === 'call-record') {
      this.pushWireEvent(call, inner as unknown as RemoteVoiceCallWireEvent, event.inputGeneration);
      this.scheduleSpeechFromRecord(call, inner.record);
    }
  }

  private scheduleSpeechFromRecord(call: ActiveRemoteCall, record: VoiceCallRecord): void {
    const speech = call.speech;
    if (!speech || this.active !== call) return;
    const inputId = speech.activeInputId;
    const replyId = inputId ? `${inputId}:reply` : null;
    const reply = replyId
      ? record.turns.find((turn) => turn.id === replyId && turn.role === 'assistant')
      : undefined;
    const handoffState = inputId
      ? record.handoffs.find((task) => task.inputId === inputId)?.state
      : undefined;

    if (inputId) {
      if (reply?.failed && reply.complete !== false) {
        this.settleSpeechInput(call, inputId, true);
      } else if (handoffState && handoffState !== 'sending') {
        this.settleSpeechInput(call, inputId);
      }
    }
    speech.latestRecord = record;

    const candidates: Array<{ id: string; text: string; complete: boolean }> = [];
    if (speech.activeInputId && reply && !reply.failed) {
      candidates.push({ id: reply.id, text: reply.text, complete: reply.complete !== false });
    }
    for (const turn of record.turns) {
      if (
        turn.role === 'assistant' &&
        turn.id.endsWith(':result') &&
        !turn.failed &&
        !speech.completedTurns.has(turn.id) &&
        !candidates.some((item) => item.id === turn.id)
      ) {
        candidates.push({ id: turn.id, text: turn.text, complete: turn.complete !== false });
      }
    }

    let enqueued = false;
    for (const turn of candidates) {
      if (speech.completedTurns.has(turn.id)) continue;
      if (!turn.complete && (!call.sentencePlayback || speech.deferredTurns.has(turn.id))) continue;
      const queued = speech.queuedTextByTurnId.get(turn.id) ?? '';
      const prose = streamingSpeechText(turn.text, turn.complete);
      if (turn.complete) {
        speech.completedTurns.add(turn.id);
        speech.deferredTurns.delete(turn.id);
      }
      if (!prose.startsWith(queued)) {
        if (turn.complete) speech.queue = speech.queue.filter((item) => item.turnId !== turn.id);
        continue;
      }
      const delta = prose.slice(queued.length);
      const ready = turn.complete ? delta : completeSpeechPrefix(delta);
      if (ready) speech.queuedTextByTurnId.set(turn.id, queued + ready);
      if (/^[\s\p{P}]*$/u.test(ready)) {
        if (inputId && turn.id === replyId && turn.complete && /^[\s\p{P}]*$/u.test(queued)) {
          this.settleSpeechInput(call, inputId);
        }
        continue;
      }
      let cursor = 0;
      for (const text of speechChunks(ready.trim(), call.sentencePlayback ? 500 : 3_500)) {
        const start = ready.indexOf(text, cursor);
        cursor = start + text.length;
        speech.queue.push({
          requestId: `sp-${++speech.requestSeq}`,
          text,
          streaming: !turn.complete,
          turnId: turn.id,
          offset: queued.length + start,
        });
        enqueued = true;
      }
    }

    if (enqueued) {
      void this.drainSpeechQueue(call);
    }
  }

  private async drainSpeechQueue(call: ActiveRemoteCall): Promise<void> {
    const speech = call.speech;
    if (!speech || speech.draining) return;
    speech.draining = true;
    try {
      while (this.active === call && speech.queue.length > 0) {
        const epoch = speech.epoch;
        const item = speech.queue.shift()!;
        speech.speaking = true;
        try {
          const started = await this.deps.service.speak(
            call.sender,
            call.callId,
            item.requestId,
            item.text,
            item.streaming,
          );
          if (this.active !== call || speech.epoch !== epoch) break;
          if ('deferred' in started) {
            const queued = speech.queuedTextByTurnId.get(item.turnId) ?? '';
            speech.queuedTextByTurnId.set(item.turnId, queued.slice(0, item.offset));
            speech.deferredTurns.add(item.turnId);
            speech.completedTurns.delete(item.turnId);
            speech.queue = speech.queue.filter((queued) => queued.turnId !== item.turnId);
            if (speech.latestRecord) this.scheduleSpeechFromRecord(call, speech.latestRecord);
            continue;
          }
          if ('format' in started) {
            this.deps.log?.warn('remote speech encoded audio unsupported', {
              callId: call.callId,
              format: started.format,
            });
            if (item.bestEffort) continue;
            this.pushWireEvent(call, { type: 'error', text: 'speech_format_unsupported' });
            speech.queue.length = 0;
            break;
          }
          await this.pumpAudioStream(call, call.callId, item.requestId, started.sampleRate);
          if (speech.epoch === epoch && speech.completedTurns.has(item.turnId) &&
              !speech.queue.some((queued) => queued.turnId === item.turnId)) {
            speech.queuedTextByTurnId.delete(item.turnId);
          }
        } catch (error) {
          if (this.active !== call || speech.epoch !== epoch) break;
          this.deps.log?.warn('remote speech synthesis failed', {
            callId: call.callId,
            reason: error instanceof Error ? error.message : 'speech_error',
          });
          if (item.bestEffort) continue;
          this.pushWireEvent(call, { type: 'error', text: 'speech' });
          speech.queue.length = 0;
          break;
        }
      }
    } finally {
      speech.draining = false;
      if (speech.queue.length === 0) {
        speech.speaking = false;
      } else if (this.active === call) {
        void this.drainSpeechQueue(call);
      }
    }
  }

  private async pumpAudioStream(
    call: ActiveRemoteCall,
    callId: string,
    itemId: string,
    sampleRate: number,
    responseSequence?: number,
  ): Promise<void> {
    const pump: ActivePump = { cancelled: false, responseSequence };
    call.pumps.add(pump);
    let seq = 0;
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    const flush = (done: boolean) => {
      if (pump.cancelled || this.active !== call) return;
      const merged = pending.length ? Buffer.concat(pending, pendingBytes) : Buffer.alloc(0);
      const trailingBytes = merged.length % 2;
      const alignedLength = merged.length - trailingBytes;
      pending.length = 0;
      pendingBytes = done ? 0 : trailingBytes;
      if (pendingBytes) pending.push(Buffer.from(merged.subarray(alignedLength)));
      if (!alignedLength && !done) return;
      try {
        call.sendPush(DL_VOICE_CALL_EVENT_CHANNEL, {
          callId,
          event: {
            type: 'realtime-audio-chunk',
            itemId,
            seq: seq++,
            pcmBase64: merged.toString('base64', 0, alignedLength),
            sampleRate,
            done,
          },
        });
        if (call.speech) call.speech.hasDispatchedAudio = true;
      } catch {
        pump.cancelled = true;
      }
    };
    try {
      while (!pump.cancelled && this.active === call) {
        const chunk = call.preview
          ? await this.deps.service.readPreview(call.sender, callId)
          : await this.deps.service.readSpeech(call.sender, callId, itemId);
        if (pump.cancelled || this.active !== call) break;
        if (chunk.pcm.byteLength > 0) {
          const buf = Buffer.from(chunk.pcm);
          pending.push(buf);
          pendingBytes += buf.byteLength;
        }
        if (chunk.done) {
          flush(true);
          break;
        }
        if (pendingBytes >= DOWNLINK_PCM_COALESCE_BYTES) {
          flush(false);
        }
      }
    } catch (error) {
      if (call.reply || call.preview) throw error;
      if (!pump.cancelled && this.active === call) {
        flush(true);
      }
    } finally {
      call.pumps.delete(pump);
    }
  }

  private async assertTarget(
    botId: string | undefined,
    sessionId: string,
    allowProviderShare?: boolean,
  ): Promise<'invalid_companion' | 'invalid_session' | null> {
    if (botId) {
      try {
        await this.deps.assertCompanion(botId, sessionId);
        return null;
      } catch {
        return 'invalid_companion';
      }
    }
    if (!this.deps.assertSession) return 'invalid_session';
    try {
      await this.deps.assertSession(sessionId, allowProviderShare);
      return null;
    } catch {
      return 'invalid_session';
    }
  }

  async handleInvoke(
    controllerDeviceId: string,
    rawRequest: unknown,
    sendPush: RemoteVoiceCallPushSender,
    isVerifiedController?: () => boolean,
  ): Promise<unknown> {
    const req = parseRemoteVoiceCallRequest(rawRequest);
    if (!req) throw new Error('invalid_request');
    const sender = this.remoteSender(controllerDeviceId);

    switch (req.op) {
      case 'open-reply': {
        if (!this.deps.supportsReplyPlayback || this.deps.isChangingAccount()) throw new Error('invalid_session');
        if (this.active || this.deps.service.isBusy()) throw new Error('busy');
        const selection = this.resolveCallConfig(req.botId).speechSelection;
        if (!selection) throw new Error('model_unavailable');
        const call: ActiveRemoteCall = {
          sender, controllerDeviceId, callId: req.callId, mode: 'speech', sentencePlayback: false,
          sendPush, pumps: new Set(), watchdog: setTimeout(() => undefined, this.idleTimeoutMs),
          reply: { segments: [], next: 0, busy: false },
        };
        this.active = call;
        this.armWatchdog(call);
        try {
          const { replyText } = await this.deps.service.startPlayback(sender, {
            ...selection, callId: req.callId, sessionId: req.sessionId, botId: req.botId,
          }, req.messageId);
          if (this.active !== call || this.deps.isChangingAccount()) throw new Error('call_ended');
          const segments = speechChunks(streamingSpeechText(replyText ?? '', true), 160);
          if (!segments.length) throw new Error('invalid_reply');
          call.reply!.segments = segments;
          return { count: segments.length };
        } catch (error) {
          if (this.active === call) await this.endActive(call);
          throw error;
        }
      }
      case 'preview-voice': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        const selection = req.selection.mode === 'realtime'
          ? normalizeRealtimeVoiceSelection(req.selection)
          : normalizeVoiceConversationSelection(req.selection);
        if (!selection) throw new Error('invalid_request');
        if (this.active?.preview && this.active.controllerDeviceId === controllerDeviceId) {
          await this.endActive(this.active);
        }
        if (this.active || this.deps.service.isBusy()) throw new Error('busy');
        const call: ActiveRemoteCall = {
          sender, controllerDeviceId, callId: req.callId,
          mode: selection.mode === 'realtime' ? 'realtime' : 'speech', sentencePlayback: false,
          sendPush, pumps: new Set(), watchdog: setTimeout(() => undefined, this.idleTimeoutMs),
          preview: true,
        };
        const assertCurrent = () => {
          if (this.deps.isChangingAccount()) throw new Error('changing_account');
          if (this.active !== call) throw new Error('call_ended');
        };
        this.active = call;
        this.armWatchdog(call);
        try {
          await this.deps.waitForCatalogReady?.();
          assertCurrent();
          if (selection.mode !== 'realtime') {
            this.requireRemoteSpeechFormat(selection);
          } else if (selection.providerId === 'xd') {
            await this.deps.prepareRealtimeGuide?.(selection.modelId);
            assertCurrent();
          }
          const started = await this.deps.service.startPreview(sender, {
            ...selection, previewId: req.callId, text: req.text,
          });
          assertCurrent();
          if (!('sampleRate' in started)) throw new Error('model_unavailable');
          await this.pumpAudioStream(call, req.callId, req.callId, started.sampleRate);
          assertCurrent();
          return { ok: true };
        } finally {
          if (this.active === call) await this.endActive(call);
        }
      }
      case 'read-segment': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        const reply = call.reply;
        if (!reply || reply.busy || reply.next !== req.index || !reply.segments[req.index]) throw new Error('invalid_request');
        reply.next++;
        reply.busy = true;
        this.armWatchdog(call);
        try {
          const itemId = String(req.index);
          const started = await this.deps.service.speak(sender, req.callId, itemId, reply.segments[req.index]);
          if (this.active !== call || !('sampleRate' in started)) throw new Error('call_ended');
          await this.pumpAudioStream(call, req.callId, itemId, started.sampleRate);
          return { ok: true };
        } catch (error) {
          if (this.active === call) await this.endActive(call);
          throw error;
        } finally {
          reply.busy = false;
        }
      }
      case 'get-settings': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        if (req.botId && this.deps.assertCompanionBot) {
          await this.deps.assertCompanionBot(req.botId);
        }
        await this.deps.waitForCatalogReady?.();
        await this.deps.prepareRealtimeModels?.();
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        return this.buildSettingsResult(req.botId);
      }

      case 'get-voices': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        await this.deps.waitForCatalogReady?.();
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        this.requireRemoteSpeechFormat(req);
        const catalog = await this.deps.service.voices({
          modelId: req.modelId,
          ...(req.providerId ? { providerId: req.providerId } : {}),
          ...(req.agent ? { agent: req.agent } : {}),
          ...(req.protocol ? { protocol: req.protocol } : {}),
        });
        return {
          voices: catalog.voices.map((v) => ({ id: v.id, name: v.name })),
          source: catalog.source,
          ...(catalog.truncated ? { truncated: true } : {}),
          ...(catalog.customVoicesUnavailable ? { customVoicesUnavailable: true } : {}),
        } satisfies RemoteVoiceCallVoicesResult;
      }

      case 'set-settings': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        await this.deps.waitForCatalogReady?.();
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        if ('scope' in req) {
          if (!this.deps.writeGlobalSettings) throw new Error('settings_unavailable');
          const patch: RemoteVoiceCallGlobalSettingsPatch = {};
          if ('mode' in req && req.mode !== undefined) {
            patch.mode = req.mode;
          }
          if ('realtimeTier' in req && req.realtimeTier !== undefined) {
            patch.realtimeTier = req.realtimeTier;
          }
          if ('realtimeTierVoice' in req && req.realtimeTierVoice !== undefined) {
            patch.realtimeTierVoice = req.realtimeTierVoice;
          }
          if ('realtimeSelection' in req && req.realtimeSelection !== undefined) {
            const normalized =
              req.realtimeSelection === null
                ? null
                : normalizeRealtimeVoiceSelection(req.realtimeSelection);
            if (normalized === undefined) throw new Error('invalid_request');
            patch.realtimeSelection = normalized;
          }
          if ('speechSelection' in req && req.speechSelection !== undefined) {
            const normalized =
              req.speechSelection === null
                ? null
                : normalizeVoiceConversationSelection(req.speechSelection);
            if (normalized === undefined) throw new Error('invalid_request');
            if (normalized) this.requireRemoteSpeechFormat(normalized);
            patch.speechSelection = normalized;
          }
          if ('sentencePlayback' in req && req.sentencePlayback !== undefined) {
            patch.sentencePlayback = req.sentencePlayback;
          }
          if ('openingGreeting' in req && req.openingGreeting !== undefined) {
            patch.openingGreeting = req.openingGreeting;
          }
          if ('playInteractionSound' in req && req.playInteractionSound !== undefined) {
            patch.playInteractionSound = req.playInteractionSound;
          }
          await this.deps.writeGlobalSettings(patch);
          return this.buildSettingsResult(undefined);
        }
        if (this.deps.assertCompanionBot) {
          await this.deps.assertCompanionBot(req.botId);
        }
        if ('override' in req) {
          if (!this.deps.writeCompanionOverride) throw new Error('settings_unavailable');
          const normalized =
            req.override === null ? null : (normalizeCompanionVoiceOverride(req.override) ?? null);
          await this.deps.writeCompanionOverride(req.botId, normalized);
          return this.buildSettingsResult(req.botId);
        }
        if (!this.deps.writeRealtimePreference) throw new Error('settings_unavailable');
        const normalized =
          req.selection === null ? null : normalizeRealtimeVoiceSelection(req.selection);
        if (normalized === undefined) throw new Error('invalid_request');
        const updated = await this.deps.writeRealtimePreference(req.botId, normalized);
        if (this.deps.readSettings) {
          return this.buildSettingsResult(req.botId);
        }
        const models = this.deps.realtimeModels();
        const resolved = resolveRemoteRealtimeSelection(
          { ...updated, realtimeSelection: undefined },
          models,
        );
        return {
          models: models.map(toRemoteModelOption),
          selection: toRemoteSelection(updated.realtimeSelection),
          previousSelection: toRemoteSelection(updated.previousRealtimeSelection),
          resolvedDefault: toRemoteSelection(resolved?.selection),
        } satisfies RemoteVoiceCallSettingsResult;
      }

      case 'probe': {
        if (this.deps.isChangingAccount()) {
          return { available: false, reason: 'changing_account' } satisfies RemoteVoiceCallProbeResult;
        }
        const targetError = await this.assertTarget(req.botId, req.sessionId);
        const resolved = this.resolveCallConfig(req.botId);
        if (targetError && (
          targetError !== 'invalid_session' || resolved.selection?.mode !== 'realtime' ||
          !isVerifiedController?.() || await this.assertTarget(req.botId, req.sessionId, true) || !isVerifiedController()
        )) {
          return { available: false, reason: targetError } satisfies RemoteVoiceCallProbeResult;
        }
        const playback = !targetError && this.deps.supportsReplyPlayback && resolved.speechSelection
          ? { readAloud: true } : {};
        if (this.deps.service.isBusy()) {
          return { available: false, reason: 'busy', ...playback } satisfies RemoteVoiceCallProbeResult;
        }
        if (!resolved.selection) {
          return { available: false, reason: 'model_unavailable', ...playback } satisfies RemoteVoiceCallProbeResult;
        }
        const protocol =
          resolved.selection.mode === 'realtime'
            ? resolved.selection.protocol
            : (resolved.selection.protocol ?? 'openai');
        return {
          available: true,
          ...playback,
          mode: resolved.mode,
          modelName: resolved.modelName ?? resolved.selection.modelId,
          voice: resolved.selection.voice,
          protocol,
        } satisfies RemoteVoiceCallProbeResult;
      }

      case 'start': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        if (this.active && this.active.controllerDeviceId === controllerDeviceId) {
          await this.endActive(this.active);
        }
        if (this.active || this.deps.service.isBusy()) throw new Error('busy');
        let resolved = this.resolveCallConfig(req.botId);
        const target = resolved.selection;
        if (!target) throw new Error('model_unavailable');
        const mode: VoiceCallMode = target.mode === 'realtime' ? 'realtime' : 'speech';
        const call: ActiveRemoteCall = {
          controllerDeviceId,
          sender,
          callId: req.callId,
          mode,
          sentencePlayback: resolved.sentencePlayback,
          sendPush,
          watchdog: setTimeout(() => undefined, this.idleTimeoutMs),
          pumps: new Set(),
          ...(mode === 'speech'
            ? {
                speech: {
                  epoch: 0,
                  interruptSeq: 0,
                  requestSeq: 0,
                  activeInputId: null,
                  queuedTextByTurnId: new Map(),
                  completedTurns: new Set(),
                  deferredTurns: new Set(),
                  latestRecord: null,
                  questionPending: false,
                  queue: [],
                  draining: false,
                  speaking: false,
                  hasDispatchedAudio: false,
                },
              }
            : {}),
        };
        this.active = call;
        this.armWatchdog(call);
        try {
          if (target.mode === 'realtime' && target.providerId === 'xd' && this.deps.prepareRealtimeGuide) {
            await this.deps.prepareRealtimeGuide(target.modelId);
            if (this.deps.isChangingAccount()) throw new Error('changing_account');
            if (this.active !== call) throw new Error('call_ended');
            if (this.deps.service.isBusy()) throw new Error('busy');
            resolved = this.resolveCallConfig(req.botId);
            if (resolved.selection?.mode !== 'realtime' ||
              voiceModelKey(resolved.selection) !== voiceModelKey(target)) throw new Error('model_unavailable');
            call.sentencePlayback = resolved.sentencePlayback;
          }
          const selection = resolved.selection;
          if (!selection) throw new Error('model_unavailable');
          const started = await this.deps.service.start(
            sender,
            {
              ...selection,
              callId: req.callId,
              ...(req.botId ? { botId: req.botId } : {}),
              sessionId: req.sessionId,
            },
            {
              skipLocalAudioGate: true,
              locale: req.locale,
              ...(selection.mode === 'realtime' && isVerifiedController?.() ? { allowProviderShare: true } : {}),
            },
          );
          if (this.active !== call) throw new Error('call_ended');
          this.armWatchdog(call);
          const protocol =
            selection.mode === 'realtime'
              ? selection.protocol
              : (selection.protocol ?? 'openai');
          this.deps.log?.info('remote voice call started', {
            callId: req.callId,
            mode,
            protocol,
          });
          const playInteractionSound = this.deps.readSettings
            ? this.deps.readSettings().playInteractionSound !== false
            : true;
          return {
            callId: req.callId,
            inputGeneration: 0,
            mode,
            protocol,
            modelName: resolved.modelName ?? selection.modelId,
            voice: selection.voice,
            ...(started?.serverModel ? { serverModel: started.serverModel } : {}),
            playInteractionSound,
            openingGreeting: resolved.openingGreeting,
            submitRetainedText: true,
          } satisfies RemoteVoiceCallStartResult;
        } catch (error) {
          this.clearActive(call);
          throw error;
        }
      }

      case 'audio': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        const raw = Buffer.from(req.pcmBase64, 'base64');
        if (
          !raw.byteLength ||
          raw.byteLength > REMOTE_VOICE_CALL_AUDIO_MAX_BYTES ||
          raw.byteLength % 2 !== 0
        ) {
          throw new Error('invalid_audio');
        }
        const pcm = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        this.deps.service.audio(sender, req.callId, pcm, undefined, req.inputGeneration);
        return { ok: true };
      }

      case 'submit-turn': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        if (this.deps.isChangingAccount() || call.reply || call.preview || call.speech?.questionPending) return false;
        this.armWatchdog(call);
        if (call.mode === 'realtime') {
          this.cancelPumps(call);
          return this.deps.service.submitRealtimeText(sender, req.callId, req.text);
        }
        this.interruptSpeech(call, 'if-playing');
        call.speech!.activeInputId = req.inputId;
        this.pushWireEvent(call, { type: 'realtime-thinking' });
        try {
          const accepted = await this.deps.service.submitTurn(sender, req.callId, req.inputId, req.text, false);
          if (!accepted) this.settleSpeechInput(call, req.inputId);
          return accepted;
        } catch (error) {
          this.settleSpeechInput(call, req.inputId, true);
          throw error;
        }
      }

      case 'finish-utterance': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        this.deps.service.finishUtterance(sender, req.callId);
        return { ok: true };
      }

      case 'play-opening-greeting': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        if (call.speech?.questionPending) {
          return { played: false } satisfies RemoteVoiceCallOpeningGreetingResult;
        }
        const result = this.deps.service.playOpeningGreeting(sender, req.callId);
        if (call.mode === 'speech' && call.speech && result.played && result.text) {
          const turnId = `opening-greeting:${call.callId}`;
          call.speech.completedTurns.add(turnId);
          call.speech.queue.push({
            requestId: `sp-${++call.speech.requestSeq}`,
            text: result.text,
            streaming: false,
            turnId,
            offset: 0,
            bestEffort: true,
          });
          void this.drainSpeechQueue(call);
        }
        return result satisfies RemoteVoiceCallOpeningGreetingResult;
      }

      case 'set-muted': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        return (await this.deps.service.setInputMuted(
          sender,
          req.callId,
          req.muted,
        )) satisfies RemoteVoiceCallSetMutedResult;
      }

      case 'interrupt': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        if (call.mode === 'speech') {
          if (req.throughResponse === undefined) this.interruptSpeech(call, 'never');
        } else {
          this.cancelPumps(call, req.throughResponse);
          this.deps.service.interrupt(sender, req.callId, req.position, req.throughResponse);
        }
        return { ok: true };
      }

      case 'set-question': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        this.deps.service.setRealtimeQuestion(sender, req.callId, req.pending);
        if (call.speech) call.speech.questionPending = req.pending;
        return { ok: true };
      }

      case 'ping': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        return { ok: true };
      }

      case 'end': {
        if (
          this.active &&
          this.active.controllerDeviceId === controllerDeviceId &&
          this.active.callId === req.callId
        ) {
          await this.endActive(this.active);
        } else {
          await this.deps.service.end(sender, req.callId);
        }
        return { ok: true };
      }
    }
  }

  private requireActive(controllerDeviceId: string, callId: string): ActiveRemoteCall {
    const call = this.active;
    if (!call || call.controllerDeviceId !== controllerDeviceId || call.callId !== callId) {
      throw new Error('call_ended');
    }
    return call;
  }

  controllerGone(controllerDeviceId: string): void {
    const call = this.active;
    if (!call || call.controllerDeviceId !== controllerDeviceId) return;
    this.deps.log?.info('remote voice call ended on controller disconnect', {
      callId: call.callId,
    });
    void this.endActive(call);
  }

  endAll(): void {
    const call = this.active;
    if (!call) return;
    void this.endActive(call);
  }
}
