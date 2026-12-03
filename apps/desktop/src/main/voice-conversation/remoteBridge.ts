import {
  DL_VOICE_CALL_EVENT_CHANNEL,
  parseRemoteVoiceCallRequest,
  REMOTE_VOICE_CALL_AUDIO_MAX_BYTES,
  REMOTE_VOICE_CALL_IDLE_TIMEOUT_MS,
  type RemoteVoiceCallModelOption,
  type RemoteVoiceCallProbeResult,
  type RemoteVoiceCallPushPayload,
  type RemoteVoiceCallSelection,
  type RemoteVoiceCallSetMutedResult,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallStartResult,
  type RemoteVoiceCallWireEvent,
} from '@cindy/device-link';
import {
  CINDY_REALTIME_MODEL_ID,
  normalizeRealtimeVoiceSelection,
  realtimeSystemVoices,
  type RealtimeVoiceModel,
  type RealtimeVoiceSelection,
} from '../../shared/realtimeVoice.js';
import {
  voiceModelKey,
  type VoiceConversationEvent,
  type VoiceConversationPreference,
} from '../../shared/voiceConversation.js';
import type { Logger } from '../logger.js';
import type { VoiceCallSender, VoiceConversationService } from './service.js';

/** Coalesce downlink 24 kHz mono PCM16 into ~100ms frames (4,800 bytes = 2,400 samples). */
const DOWNLINK_PCM_COALESCE_BYTES = 4_800;
const DOWNLINK_SAMPLE_RATE = 24_000;

export type RemoteVoiceCallPushSender = (
  channel: typeof DL_VOICE_CALL_EVENT_CHANNEL,
  payload: RemoteVoiceCallPushPayload,
) => void;

type ActivePump = { cancelled: boolean };

type ActiveRemoteCall = {
  controllerDeviceId: string;
  sender: string;
  callId: string;
  sendPush: RemoteVoiceCallPushSender;
  watchdog: ReturnType<typeof setTimeout>;
  pumps: Set<ActivePump>;
};

export type RemoteVoiceCallBridgeDeps = {
  service: VoiceConversationService;
  assertCompanion(botId: string, sessionId: string): Promise<void>;
  /** Validates a non-hidden companion botId without requiring sessionId (for settings reads/writes). */
  assertCompanionBot?(botId: string): Promise<void>;
  isChangingAccount(): boolean;
  readPreference(botId: string): VoiceConversationPreference;
  /** Validates connection eligibility and persists the companion's realtime voice selection. */
  writeRealtimePreference?(
    botId: string,
    selection: RealtimeVoiceSelection | null,
  ): Promise<VoiceConversationPreference>;
  waitForCatalogReady?(): Promise<void>;
  realtimeModels(): RealtimeVoiceModel[];
  idleTimeoutMs?: number;
  log?: Pick<Logger, 'debug' | 'info' | 'warn'>;
};

function toRemoteModelOption(model: RealtimeVoiceModel): RemoteVoiceCallModelOption {
  const protocol = model.protocol ?? 'openai-realtime';
  const systemVoices =
    model.systemVoices && model.systemVoices.length > 0
      ? model.systemVoices.map((v) => ({ id: v.id, name: v.name }))
      : realtimeSystemVoices(protocol, model.id).map((v) => ({ id: v.id, name: v.name }));
  return {
    id: model.id,
    name: model.name,
    providerId: model.providerId,
    providerName: model.providerName,
    ...(model.agent ? { agent: model.agent } : {}),
    ...(model.protocol ? { protocol: model.protocol } : {}),
    protocolLocked: model.protocolLocked,
    ...(model.pickerVisible !== undefined ? { pickerVisible: model.pickerVisible } : {}),
    systemVoices,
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
    protocol: selection.protocol,
    ...(selection.speed !== undefined ? { speed: selection.speed } : {}),
  };
}

export function resolveRemoteRealtimeSelection(
  preference: VoiceConversationPreference,
  models: readonly RealtimeVoiceModel[],
): { selection: RealtimeVoiceSelection; modelName: string } | null {
  if (preference.realtimeSelection) {
    const saved = preference.realtimeSelection;
    const matched = models.find((m) => voiceModelKey(m) === voiceModelKey(saved));
    if (matched) {
      return {
        selection: {
          ...saved,
          protocol: matched.protocolLocked && matched.protocol ? matched.protocol : saved.protocol,
        },
        modelName: matched.name,
      };
    }
    return null;
  }
  const gatewayDefault = models.find(
    (m) => m.providerId === 'xd' && m.id === CINDY_REALTIME_MODEL_ID,
  );
  const candidate =
    gatewayDefault ??
    models.find((m) => m.pickerVisible !== false && m.protocol !== undefined);
  if (!candidate) return null;
  const protocol = candidate.protocol ?? 'openai-realtime';
  const voice =
    candidate.systemVoices?.[0]?.id ??
    realtimeSystemVoices(protocol, candidate.id)[0]?.id ??
    'alloy';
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

/**
 * Bridges a single same-account remote controller (Mobile over Device-Link) onto
 * Desktop Main's `VoiceConversationService`.
 *
 * All model credentials, companion memory/task context, handoff queueing, and
 * `VoiceCallRecord` persistence remain on Desktop Main; only 16 kHz uplink PCM,
 * 24 kHz downlink PCM chunks, and structured call events cross Device-Link.
 */
export class RemoteVoiceCallBridge {
  private active: ActiveRemoteCall | null = null;
  private readonly idleTimeoutMs: number;

  constructor(private readonly deps: RemoteVoiceCallBridgeDeps) {
    this.idleTimeoutMs = deps.idleTimeoutMs ?? REMOTE_VOICE_CALL_IDLE_TIMEOUT_MS;
  }

  private remoteSender(deviceId: string): string {
    return `remote:${deviceId}`;
  }

  private cancelPumps(call: ActiveRemoteCall): void {
    for (const pump of call.pumps) pump.cancelled = true;
    call.pumps.clear();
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
    this.active = null;
  }

  private async endActive(call: ActiveRemoteCall): Promise<void> {
    this.clearActive(call);
    await this.deps.service.end(call.sender, call.callId);
  }

  /** Called by `VoiceConversationService` emit sink for string (remote) senders. */
  handleServiceEvent(sender: VoiceCallSender, event: VoiceConversationEvent): void {
    if (typeof sender !== 'string') return;
    const call = this.active;
    if (!call || call.sender !== sender || call.callId !== event.callId) return;
    const inner = event.event;
    if (inner.type === 'dictation-suspended') return;
    if (inner.type === 'realtime-audio') {
      void this.pumpRealtimeAudio(call, event.callId, inner.itemId);
      return;
    }
    if (
      inner.type === 'realtime-interrupt' ||
      inner.type === 'realtime-reconnecting' ||
      inner.type === 'ended'
    ) {
      this.cancelPumps(call);
    }
    const wireEvent = inner as RemoteVoiceCallWireEvent;
    try {
      call.sendPush(DL_VOICE_CALL_EVENT_CHANNEL, {
        callId: event.callId,
        ...(event.inputGeneration !== undefined
          ? { inputGeneration: event.inputGeneration }
          : {}),
        event: wireEvent,
      });
    } catch {
      /* Link may be closing; watchdog or controllerGone handles cleanup. */
    }
    if (inner.type === 'ended') {
      this.clearActive(call);
    }
  }

  private async pumpRealtimeAudio(
    call: ActiveRemoteCall,
    callId: string,
    itemId: string,
  ): Promise<void> {
    const pump: ActivePump = { cancelled: false };
    call.pumps.add(pump);
    let seq = 0;
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    const flush = (done: boolean) => {
      if (pump.cancelled || this.active !== call) return;
      const merged = pending.length ? Buffer.concat(pending, pendingBytes) : Buffer.alloc(0);
      pending.length = 0;
      pendingBytes = 0;
      if (!merged.length && !done) return;
      try {
        call.sendPush(DL_VOICE_CALL_EVENT_CHANNEL, {
          callId,
          event: {
            type: 'realtime-audio-chunk',
            itemId,
            seq: seq++,
            pcmBase64: merged.toString('base64'),
            sampleRate: DOWNLINK_SAMPLE_RATE,
            done,
          },
        });
      } catch {
        pump.cancelled = true;
      }
    };
    try {
      while (!pump.cancelled && this.active === call) {
        const chunk = await this.deps.service.readSpeech(call.sender, callId, itemId);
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
    } catch {
      if (!pump.cancelled && this.active === call) {
        flush(true);
      }
    } finally {
      call.pumps.delete(pump);
    }
  }

  async handleInvoke(
    controllerDeviceId: string,
    rawRequest: unknown,
    sendPush: RemoteVoiceCallPushSender,
  ): Promise<unknown> {
    const req = parseRemoteVoiceCallRequest(rawRequest);
    if (!req) throw new Error('invalid_request');
    const sender = this.remoteSender(controllerDeviceId);

    switch (req.op) {
      case 'get-settings': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        if (this.deps.assertCompanionBot) {
          await this.deps.assertCompanionBot(req.botId);
        }
        await this.deps.waitForCatalogReady?.();
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        const models = this.deps.realtimeModels();
        const pref = this.deps.readPreference(req.botId);
        const resolved = resolveRemoteRealtimeSelection(
          { ...pref, realtimeSelection: undefined },
          models,
        );
        return {
          models: models.map(toRemoteModelOption),
          selection: toRemoteSelection(pref.realtimeSelection),
          previousSelection: toRemoteSelection(pref.previousRealtimeSelection),
          resolvedDefault: toRemoteSelection(resolved?.selection),
        } satisfies RemoteVoiceCallSettingsResult;
      }

      case 'set-settings': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        if (!this.deps.writeRealtimePreference) throw new Error('settings_unavailable');
        if (this.deps.assertCompanionBot) {
          await this.deps.assertCompanionBot(req.botId);
        }
        await this.deps.waitForCatalogReady?.();
        const normalized =
          req.selection === null ? null : normalizeRealtimeVoiceSelection(req.selection);
        if (normalized === undefined) throw new Error('invalid_request');
        const updated = await this.deps.writeRealtimePreference(req.botId, normalized);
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
        try {
          await this.deps.assertCompanion(req.botId, req.sessionId);
        } catch {
          return { available: false, reason: 'invalid_companion' } satisfies RemoteVoiceCallProbeResult;
        }
        if (this.deps.service.isBusy()) {
          return { available: false, reason: 'busy' } satisfies RemoteVoiceCallProbeResult;
        }
        const resolved = resolveRemoteRealtimeSelection(
          this.deps.readPreference(req.botId),
          this.deps.realtimeModels(),
        );
        if (!resolved) {
          return { available: false, reason: 'model_unavailable' } satisfies RemoteVoiceCallProbeResult;
        }
        return {
          available: true,
          modelName: resolved.modelName,
          voice: resolved.selection.voice,
          protocol: resolved.selection.protocol,
        } satisfies RemoteVoiceCallProbeResult;
      }

      case 'start': {
        if (this.deps.isChangingAccount()) throw new Error('changing_account');
        if (this.active && this.active.controllerDeviceId === controllerDeviceId) {
          await this.endActive(this.active);
        }
        if (this.deps.service.isBusy()) throw new Error('busy');
        const resolved = resolveRemoteRealtimeSelection(
          this.deps.readPreference(req.botId),
          this.deps.realtimeModels(),
        );
        if (!resolved) throw new Error('model_unavailable');
        const call: ActiveRemoteCall = {
          controllerDeviceId,
          sender,
          callId: req.callId,
          sendPush,
          watchdog: setTimeout(() => undefined, this.idleTimeoutMs),
          pumps: new Set(),
        };
        this.active = call;
        this.armWatchdog(call);
        try {
          await this.deps.service.start(
            sender,
            {
              ...resolved.selection,
              callId: req.callId,
              botId: req.botId,
              sessionId: req.sessionId,
            },
            { skipLocalAudioGate: true, locale: req.locale },
          );
          if (this.active !== call) throw new Error('call_ended');
          this.armWatchdog(call);
          this.deps.log?.info('remote voice call started', {
            callId: req.callId,
            protocol: resolved.selection.protocol,
          });
          return {
            callId: req.callId,
            inputGeneration: 0,
            protocol: resolved.selection.protocol ?? 'openai-realtime',
            modelName: resolved.modelName,
            voice: resolved.selection.voice,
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
        this.cancelPumps(call);
        this.deps.service.interrupt(sender, req.callId, req.position, req.throughResponse);
        return { ok: true };
      }

      case 'set-question': {
        const call = this.requireActive(controllerDeviceId, req.callId);
        this.armWatchdog(call);
        this.deps.service.setRealtimeQuestion(sender, req.callId, req.pending);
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

  /** Clean up any active remote call owned by a disconnected/revoked controller. */
  controllerGone(controllerDeviceId: string): void {
    const call = this.active;
    if (!call || call.controllerDeviceId !== controllerDeviceId) return;
    this.deps.log?.info('remote voice call ended on controller disconnect', {
      callId: call.callId,
    });
    void this.endActive(call);
  }

  /** Clean up any active remote call (e.g. host shutdown or device-link stop). */
  endAll(): void {
    const call = this.active;
    if (!call) return;
    void this.endActive(call);
  }
}
