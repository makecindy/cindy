import type { canUseRemoteCompanionModel } from './remoteCompanionModel.js';
import {
  DL_VOICE_CALL_CHANNEL,
  REMOTE_VOICE_CALL_AUDIO_MAX_BYTES,
  REMOTE_VOICE_CALL_PING_INTERVAL_MS,
  isScopedPeer,
  parseRemoteVoiceCallPushPayload,
  type InvokeResultPayload,
  type RemoteVoiceCallOpeningGreetingResult,
  type RemoteVoiceCallPushPayload,
  type RemoteVoiceCallRequest,
  type RemoteVoiceCallSetMutedResult,
  type RemoteVoiceCallStartResult,
} from '@cindy/device-link';
import type { AudioGate } from '@cindy/voice-input-core';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc.js';
import type { RealtimePlaybackPosition } from '../../shared/realtimeVoice.js';
import {
  readVoiceCallRecord,
  type RemoteVoiceConversationStart,
  type VoiceCallMode,
  type VoiceConversationEvent,
  type VoiceConversationStartResult,
  type VoiceOpeningGreetingResult,
} from '../../shared/voiceConversation.js';
import type { Logger } from '../logger.js';
import { acquireVoiceConversationLease, releaseVoiceConversationLease } from './lease.js';

const UPLINK_TARGET_BYTES = 2_560;
const UPLINK_MAX_BUFFER_BYTES = 64_000;
const UPLINK_FLUSH_DELAY_MS = 100;
const MAX_CONSECUTIVE_PING_FAILURES = 2;
const MAX_SPEECH_STREAMS = 64;
const MAX_SPEECH_STREAM_BYTES = 4 * 1024 * 1024;

export type DesktopRemoteVoiceTransport = {
  probeRemoteModel?: typeof canUseRemoteCompanionModel;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
  ): Promise<InvokeResultPayload>;
  subscribeEvent(
    listener: (deviceId: string, payload: unknown) => void,
  ): () => void;
  subscribePushChannel(
    listener: (deviceId: string, channel: string) => void,
  ): () => void;
};

export type DesktopRemoteVoiceLease = {
  acquire(callId: string): boolean;
  release(callId: string): void;
};

export type DesktopRemoteVoiceClientDeps = {
  getTransport(): DesktopRemoteVoiceTransport | null;
  hasDictation(): boolean;
  isBusy(): boolean;
  isAccountChanging(): boolean;
  owner(): string;
  createAudioGate?(onFiltered: () => void): AudioGate | undefined;
  emit(sender: number, event: VoiceConversationEvent): void;
  log?: Pick<Logger, 'debug' | 'info' | 'warn'>;
  pingIntervalMs?: number;
  uplinkFlushDelayMs?: number;
  lease?: DesktopRemoteVoiceLease;
  onAppSessionInvalidated?(listener: () => void): () => void;
};

type SpeechStreamQueue = {
  chunks: ArrayBuffer[];
  queuedBytes: number;
  done: boolean;
  waiters: Array<() => void>;
};

type ActiveRemoteCall = {
  sender: number;
  callId: string;
  leaseId: string;
  deviceId: string;
  botId?: string;
  sessionId: string;
  owner: string;
  mode: VoiceCallMode;
  inputGeneration: number;
  muted: boolean;
  dictationSuspended: boolean;
  reconnecting: boolean;
  ended: boolean;
  started: boolean;
  submitRetainedText: boolean;
  gate?: AudioGate;
  uplinkQueue: Uint8Array[];
  uplinkQueuedBytes: number;
  uplinkInFlight: boolean;
  uplinkIdleWaiters: Array<() => void>;
  uplinkFlushTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  speechStreams: Map<string, SpeechStreamQueue>;
  unsubEvent: (() => void) | null;
  unsubPush: (() => void) | null;
  unsubSession: (() => void) | null;
};

type ClassifiedRemoteError =
  | 'remote_unsupported_host'
  | 'busy'
  | 'quota_exceeded'
  | 'realtime_guide_outdated'
  | 'remote_model_unavailable'
  | 'remote_host_offline'
  | 'call_ended'
  | 'invalid_companion'
  | 'invalid_session'
  | 'connection';

class RemoteVoiceInvokeError extends Error {
  constructor(readonly kind: ClassifiedRemoteError) {
    super(kind);
  }
}

function extractErrorDetails(error: unknown): { code: string; message: string } {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : String(error ?? '');
  return { code, message };
}

const STRUCTURED_BRACKET_RE = /^\[([A-Z][A-Z0-9_]*)\](?:\s+(.*))?$/;
const STRUCTURED_TAG_RE = /^([A-Z][A-Z0-9_]*):\s*(.*)$/;
const STRUCTURED_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

const UNSUPPORTED_HOST_TOKENS = new Set([
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'VOICE_CALL_UNAVAILABLE',
]);
const BUSY_TOKENS = new Set(['VOICE_CONVERSATION_BUSY', 'busy']);
const QUOTA_EXCEEDED_TOKENS = new Set(['VOICE_QUOTA_EXCEEDED', 'quota_exceeded']);
const GUIDE_OUTDATED_TOKENS = new Set([
  'VOICE_REALTIME_GUIDE_OUTDATED',
  'realtime_guide_outdated',
]);
const MODEL_UNAVAILABLE_TOKENS = new Set([
  'VOICE_MODEL_UNAVAILABLE',
  'model_unavailable',
  'realtime_model_unavailable',
  'speech_format_unsupported',
]);
const CALL_ENDED_TOKENS = new Set(['VOICE_CALL_ENDED', 'call_ended']);
const HOST_OFFLINE_TOKENS = new Set([
  'DEVICE_OFFLINE',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'REMOTE_DISABLED',
  'DEVICE_LINK_REMOTE_DISABLED',
  'ACCESS_REVOKED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'NOT_CONNECTED',
  'LINK_NOT_OPEN',
  'PEER_UNAVAILABLE',
  'PEER_OFFLINE',
  'STANDBY',
  'DEVICE_LINK_NOT_CONNECTED',
]);

function parseStructuredErrorTokens(code: string, message: string): Set<string> {
  const tokens = new Set<string>();
  const trimmedCode = code.trim();
  if (trimmedCode) tokens.add(trimmedCode);

  let remainder = message.trim();
  for (let depth = 0; depth < 3 && remainder; depth += 1) {
    if (STRUCTURED_TOKEN_RE.test(remainder)) {
      tokens.add(remainder);
      break;
    }
    const bracketMatch = STRUCTURED_BRACKET_RE.exec(remainder);
    if (bracketMatch) {
      tokens.add(bracketMatch[1]!);
      remainder = (bracketMatch[2] ?? '').trim();
      continue;
    }
    const tagMatch = STRUCTURED_TAG_RE.exec(remainder);
    if (tagMatch) {
      tokens.add(tagMatch[1]!);
      remainder = (tagMatch[2] ?? '').trim();
      continue;
    }
    break;
  }
  return tokens;
}

function hasAnyToken(tokens: ReadonlySet<string>, candidates: ReadonlySet<string>): boolean {
  for (const candidate of candidates) {
    if (tokens.has(candidate)) return true;
  }
  return false;
}

function classifyRemoteError(error: unknown, isOrdinarySession = false): ClassifiedRemoteError {
  if (error instanceof RemoteVoiceInvokeError) return error.kind;
  const { code, message } = extractErrorDetails(error);
  const tokens = parseStructuredErrorTokens(code, message);
  if (
    hasAnyToken(tokens, UNSUPPORTED_HOST_TOKENS) ||
    (isOrdinarySession && tokens.has('invalid_request'))
  ) {
    return 'remote_unsupported_host';
  }
  if (hasAnyToken(tokens, BUSY_TOKENS)) {
    return 'busy';
  }
  if (hasAnyToken(tokens, QUOTA_EXCEEDED_TOKENS)) {
    return 'quota_exceeded';
  }
  if (hasAnyToken(tokens, GUIDE_OUTDATED_TOKENS)) {
    return 'realtime_guide_outdated';
  }
  if (hasAnyToken(tokens, MODEL_UNAVAILABLE_TOKENS)) {
    return 'remote_model_unavailable';
  }
  if (hasAnyToken(tokens, CALL_ENDED_TOKENS)) {
    return 'call_ended';
  }
  if (tokens.has('invalid_companion')) {
    return 'invalid_companion';
  }
  if (tokens.has('invalid_session')) {
    return 'invalid_session';
  }
  if (hasAnyToken(tokens, HOST_OFFLINE_TOKENS)) {
    return 'remote_host_offline';
  }
  return 'connection';
}

function decodeBase64Pcm(base64: string): ArrayBuffer {
  if (!base64) return new ArrayBuffer(0);
  const raw = Buffer.from(base64, 'base64');
  const alignedLength = raw.byteLength - (raw.byteLength % 2);
  if (alignedLength <= 0) return new ArrayBuffer(0);
  const copy = new Uint8Array(alignedLength);
  copy.set(raw.subarray(0, alignedLength));
  return copy.buffer;
}

function mergeArrayBuffers(chunks: readonly ArrayBuffer[]): ArrayBuffer {
  if (chunks.length === 0) return new ArrayBuffer(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

function wakeStream(stream: SpeechStreamQueue): void {
  const waiters = stream.waiters.splice(0);
  for (const wake of waiters) wake();
}

function wakeUplinkWaiters(call: ActiveRemoteCall): void {
  const waiters = call.uplinkIdleWaiters.splice(0);
  for (const wake of waiters) wake();
}

export class DesktopRemoteVoiceClient {
  private call: ActiveRemoteCall | null = null;
  private readonly lease: DesktopRemoteVoiceLease;

  constructor(private readonly deps: DesktopRemoteVoiceClientDeps) {
    this.lease = deps.lease ?? {
      acquire: acquireVoiceConversationLease,
      release: releaseVoiceConversationLease,
    };
  }

  isBusy(): boolean {
    return this.call !== null;
  }

  ownsCall(sender: number, callId: string): boolean {
    return Boolean(this.call && !this.call.ended && this.call.sender === sender && this.call.callId === callId);
  }

  canSuspendForDictation(): boolean {
    return Boolean(this.call && !this.call.ended && this.call.started);
  }

  async start(
    sender: number,
    input: RemoteVoiceConversationStart,
  ): Promise<VoiceConversationStartResult> {
    if (this.deps.isAccountChanging()) throw new Error('changing_account');
    const deviceId = input.deviceId.trim();
    if (!deviceId || isScopedPeer(deviceId)) throw new Error('remote_unsupported_host');
    const transport = this.deps.getTransport();
    if (!transport) throw new Error('remote_host_offline');
    if (this.call || this.deps.hasDictation() || this.deps.isBusy()) throw new Error('busy');

    const leaseId = `remote:${input.callId}`;
    if (!this.lease.acquire(leaseId)) throw new Error('busy');

    const call: ActiveRemoteCall = {
      sender,
      callId: input.callId,
      leaseId,
      deviceId,
      ...(input.botId ? { botId: input.botId } : {}),
      sessionId: input.sessionId,
      owner: this.deps.owner(),
      mode: 'realtime',
      inputGeneration: 0,
      muted: false,
      dictationSuspended: false,
      reconnecting: false,
      ended: false,
      started: false,
      submitRetainedText: false,
      uplinkQueue: [],
      uplinkQueuedBytes: 0,
      uplinkInFlight: false,
      uplinkIdleWaiters: [],
      uplinkFlushTimer: null,
      pingTimer: null,
      speechStreams: new Map(),
      unsubEvent: null,
      unsubPush: null,
      unsubSession: null,
    };
    this.call = call;

    call.unsubEvent = transport.subscribeEvent((srcDeviceId, rawPayload) => {
      if (this.call !== call || call.ended || srcDeviceId !== call.deviceId) return;
      const parsed = parseRemoteVoiceCallPushPayload(rawPayload);
      if (!parsed || parsed.callId !== call.callId) return;
      this.handlePushPayload(call, parsed);
    });
    call.unsubPush = transport.subscribePushChannel((srcDeviceId, channel) => {
      if (
        this.call !== call ||
        call.ended ||
        srcDeviceId !== call.deviceId ||
        channel !== DEVICE_LINK_PUSH.ACCESS_REVOKED
      ) {
        return;
      }
      this.failActiveCall(call, 'host_offline', false);
    });
    if (this.deps.onAppSessionInvalidated) {
      call.unsubSession = this.deps.onAppSessionInvalidated(() => {
        if (this.call === call && !call.ended) {
          void this.end(call.sender, call.callId);
        }
      });
    }

    let started: RemoteVoiceCallStartResult;
    try {
      started = await this.invokeRemote<RemoteVoiceCallStartResult>(
        transport,
        deviceId,
        {
          op: 'start',
          callId: input.callId,
          ...(input.botId ? { botId: input.botId } : {}),
          sessionId: input.sessionId,
          ...(input.locale ? { locale: input.locale } : {}),
        },
        !input.botId,
      );
    } catch (error) {
      this.teardownCall(call, false);
      throw error;
    }

    if (
      this.call !== call ||
      call.ended ||
      this.deps.isAccountChanging() ||
      this.deps.owner() !== call.owner
    ) {
      const accountChanged = this.deps.isAccountChanging() || this.deps.owner() !== call.owner;
      this.teardownCall(call, false);
      void this.sendEndBestEffort(call);
      throw new Error(accountChanged ? 'changing_account' : 'connection');
    }

    call.inputGeneration =
      typeof started?.inputGeneration === 'number' &&
      Number.isSafeInteger(started.inputGeneration) &&
      started.inputGeneration >= 0
        ? started.inputGeneration
        : 0;
    const serverModel =
      typeof started?.serverModel === 'string' &&
      started.serverModel.length > 0 &&
      started.serverModel.length <= 128
        ? started.serverModel
        : undefined;
    call.mode = started?.mode === 'speech' ? 'speech' : 'realtime';
    call.submitRetainedText = started?.submitRetainedText === true;
    call.started = true;
    this.attachAudioGate(call);
    this.startKeepalive(call);
    this.deps.log?.info('remote voice call started', {
      callId: call.callId,
      mode: call.mode,
    });

    return {
      callId: call.callId,
      inputGeneration: call.inputGeneration,
      mode: call.mode,
      openingGreeting: started?.openingGreeting === true,
      playInteractionSound: started?.playInteractionSound !== false,
      ...(serverModel ? { serverModel } : {}),
      ...(call.submitRetainedText ? { submitRetainedText: true as const } : {}),
    };
  }

  audio(sender: number, callId: string, pcm: ArrayBuffer, inputGeneration = 0): void {
    const call = this.call;
    if (!call || call.ended || call.sender !== sender || call.callId !== callId) return;
    if (this.deps.owner() !== call.owner) {
      void this.end(sender, callId);
      return;
    }
    if (inputGeneration !== call.inputGeneration) return;
    if (call.muted || call.dictationSuspended || call.reconnecting) return;
    if (call.gate) {
      call.gate.push(pcm);
    } else {
      this.enqueueUplink(call, pcm);
    }
  }

  async readSpeech(
    sender: number,
    callId: string,
    requestId: string,
  ): Promise<{ pcm: ArrayBuffer; done: boolean }> {
    const call = this.requireCall(sender, callId);
    const stream = call.speechStreams.get(requestId);
    if (!stream) return { pcm: new ArrayBuffer(0), done: true };
    if (stream.chunks.length === 0 && !stream.done) {
      await new Promise<void>((resolve) => {
        stream.waiters.push(resolve);
      });
    }
    if (stream.chunks.length > 0) {
      const pcm = mergeArrayBuffers(stream.chunks.splice(0));
      stream.queuedBytes = 0;
      const done = stream.done;
      if (done) call.speechStreams.delete(requestId);
      return { pcm, done };
    }
    if (stream.done) call.speechStreams.delete(requestId);
    return { pcm: new ArrayBuffer(0), done: true };
  }

  async setInputMuted(
    sender: number,
    callId: string,
    muted: boolean,
  ): Promise<{ inputGeneration: number }> {
    const call = this.requireCall(sender, callId);
    call.muted = muted;
    if (call.dictationSuspended) {
      return { inputGeneration: call.inputGeneration };
    }
    if (muted) {
      this.clearUplink(call);
      this.detachAudioGate(call);
    }
    const transport = this.deps.getTransport();
    if (!transport) {
      this.failActiveCall(call, 'host_offline', false);
      throw new Error('remote_host_offline');
    }
    const result = await this.invokeRemote<RemoteVoiceCallSetMutedResult>(
      transport,
      call.deviceId,
      { op: 'set-muted', callId: call.callId, muted },
    );
    if (this.call !== call || call.ended) throw new Error('call_ended');
    if (
      typeof result?.inputGeneration === 'number' &&
      Number.isSafeInteger(result.inputGeneration) &&
      result.inputGeneration >= 0
    ) {
      call.inputGeneration = result.inputGeneration;
    }
    if (!muted && !call.dictationSuspended && !call.reconnecting) {
      this.attachAudioGate(call);
    }
    return { inputGeneration: call.inputGeneration };
  }

  async interrupt(
    sender: number,
    callId: string,
    position?: RealtimePlaybackPosition,
    throughResponse?: number,
  ): Promise<void> {
    const call = this.requireCall(sender, callId);
    this.clearSpeechStreams(call);
    const transport = this.deps.getTransport();
    if (!transport) return;
    await this.invokeRemote(transport, call.deviceId, {
      op: 'interrupt',
      callId: call.callId,
      ...(position ? { position } : {}),
      ...(throughResponse !== undefined ? { throughResponse } : {}),
    });
  }

  async submitTurn(sender: number, callId: string, inputId: string, text: string): Promise<boolean> {
    const call = this.requireCall(sender, callId);
    if (!call.submitRetainedText) return false;
    const transport = this.deps.getTransport();
    if (!transport) throw new Error('remote_host_offline');
    const accepted = await this.invokeRemote<boolean>(transport, call.deviceId, {
      op: 'submit-turn', callId, inputId, text,
    });
    return accepted === true;
  }

  async finishUtterance(sender: number, callId: string): Promise<void> {
    const call = this.requireCall(sender, callId);
    if (call.gate) {
      await call.gate.finish().catch(() => undefined);
      if (this.call !== call || call.ended) return;
    }
    await this.flushUplink(call, true);
    if (this.call !== call || call.ended) return;
    const transport = this.deps.getTransport();
    if (!transport) throw new Error('remote_host_offline');
    await this.invokeRemote(transport, call.deviceId, {
      op: 'finish-utterance',
      callId: call.callId,
    });
  }

  async playOpeningGreeting(
    sender: number,
    callId: string,
  ): Promise<VoiceOpeningGreetingResult> {
    const call = this.requireCall(sender, callId);
    const transport = this.deps.getTransport();
    if (!transport) return { played: false };
    try {
      const result = await this.invokeRemote<RemoteVoiceCallOpeningGreetingResult>(
        transport,
        call.deviceId,
        { op: 'play-opening-greeting', callId: call.callId },
      );
      return {
        played: result?.played === true,
        ...(typeof result?.text === 'string' && result.text ? { text: result.text } : {}),
      };
    } catch {
      return { played: false };
    }
  }

  async setRealtimeQuestion(
    sender: number,
    callId: string,
    pending: boolean,
  ): Promise<void> {
    const call = this.requireCall(sender, callId);
    const transport = this.deps.getTransport();
    if (!transport) throw new Error('remote_host_offline');
    await this.invokeRemote(transport, call.deviceId, {
      op: 'set-question',
      callId: call.callId,
      pending,
    });
  }

  async suspendForDictation(): Promise<boolean> {
    const call = this.call;
    if (!call || call.ended) return true;
    if (!call.started) return false;
    if (call.dictationSuspended) return true;
    call.dictationSuspended = true;
    this.clearUplink(call);
    this.detachAudioGate(call);
    if (!call.muted) {
      const transport = this.deps.getTransport();
      if (transport) {
        try {
          const result = await this.invokeRemote<RemoteVoiceCallSetMutedResult>(
            transport,
            call.deviceId,
            { op: 'set-muted', callId: call.callId, muted: true },
          );
          if (
            this.call === call &&
            !call.ended &&
            typeof result?.inputGeneration === 'number' &&
            Number.isSafeInteger(result.inputGeneration) &&
            result.inputGeneration >= 0
          ) {
            call.inputGeneration = result.inputGeneration;
          }
        } catch {
        }
      }
    }
    if (this.call === call && !call.ended && this.deps.owner() === call.owner) {
      this.emit(call, { type: 'dictation-suspended', suspended: true });
    }
    return true;
  }

  async resumeFromDictation(): Promise<void> {
    const call = this.call;
    if (!call || call.ended || !call.dictationSuspended) return;
    call.dictationSuspended = false;
    if (this.deps.owner() !== call.owner) return;
    if (!call.muted) {
      const transport = this.deps.getTransport();
      if (!transport) {
        this.failActiveCall(call, 'host_offline', false);
        return;
      }
      try {
        const result = await this.invokeRemote<RemoteVoiceCallSetMutedResult>(
          transport,
          call.deviceId,
          { op: 'set-muted', callId: call.callId, muted: false },
        );
        if (this.call !== call || call.ended || call.dictationSuspended) return;
        if (
          typeof result?.inputGeneration === 'number' &&
          Number.isSafeInteger(result.inputGeneration) &&
          result.inputGeneration >= 0
        ) {
          call.inputGeneration = result.inputGeneration;
        }
        if (!call.reconnecting) {
          this.attachAudioGate(call);
        }
      } catch (error) {
        if (this.call !== call || call.ended) return;
        const kind = classifyRemoteError(error);
        if (kind === 'remote_host_offline') {
          this.failActiveCall(call, 'host_offline', false);
        } else if (kind === 'call_ended') {
          this.failActiveCall(call, 'connection', false);
        } else {
          this.failActiveCall(call, 'connection', call.started);
        }
        return;
      }
    }
    if (this.call === call && !call.ended && !call.dictationSuspended && this.deps.owner() === call.owner) {
      this.emit(call, { type: 'dictation-suspended', suspended: false });
    }
  }

  async end(sender: number, callId?: string): Promise<void> {
    const call = this.call;
    if (!call || call.sender !== sender || (callId && call.callId !== callId)) return;
    const wasStarted = call.started;
    this.teardownCall(call, false);
    if (wasStarted) {
      await this.sendEndBestEffort(call);
    }
  }

  private requireCall(sender: number, callId: string): ActiveRemoteCall {
    const call = this.call;
    if (!call || call.ended || call.sender !== sender || call.callId !== callId) {
      throw new Error('call_ended');
    }
    if (call.owner !== this.deps.owner()) {
      void this.end(sender, callId);
      throw new Error('call_ended');
    }
    return call;
  }

  private async invokeRemote<T = unknown>(
    transport: DesktopRemoteVoiceTransport,
    deviceId: string,
    request: RemoteVoiceCallRequest,
    isOrdinarySession = false,
  ): Promise<T> {
    const response = await transport.invoke(deviceId, DL_VOICE_CALL_CHANNEL, [request]).catch((error) => {
      throw new RemoteVoiceInvokeError(classifyRemoteError(error, isOrdinarySession));
    });
    if (!response.ok) {
      throw new RemoteVoiceInvokeError(classifyRemoteError(response.error, isOrdinarySession));
    }
    return response.result as T;
  }

  private attachAudioGate(call: ActiveRemoteCall): void {
    this.detachAudioGate(call);
    if (!this.deps.createAudioGate) return;
    const gate = this.deps.createAudioGate(() => {
      if (this.call !== call || call.ended) return;
      this.emit(call, { type: 'speaker-filtered' });
    });
    if (!gate) return;
    call.gate = gate;
    gate.begin((pcm) => {
      if (
        this.call !== call ||
        call.ended ||
        call.muted ||
        call.dictationSuspended ||
        call.reconnecting
      ) {
        return;
      }
      this.enqueueUplink(call, pcm);
    });
  }

  private detachAudioGate(call: ActiveRemoteCall): void {
    const gate = call.gate;
    call.gate = undefined;
    gate?.abort();
  }

  private enqueueUplink(call: ActiveRemoteCall, pcm: ArrayBuffer): void {
    if (
      this.call !== call ||
      call.ended ||
      call.muted ||
      call.dictationSuspended ||
      call.reconnecting
    ) {
      return;
    }
    const bytes = new Uint8Array(pcm);
    if (!bytes.byteLength) return;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    call.uplinkQueue.push(copy);
    call.uplinkQueuedBytes += copy.byteLength;
    while (call.uplinkQueuedBytes > UPLINK_MAX_BUFFER_BYTES && call.uplinkQueue.length > 1) {
      const dropped = call.uplinkQueue.shift()!;
      call.uplinkQueuedBytes -= dropped.byteLength;
    }
    if (call.uplinkQueuedBytes >= UPLINK_TARGET_BYTES) {
      this.clearUplinkFlushTimer(call);
      if (!call.uplinkInFlight) void this.flushUplink(call);
      return;
    }
    if (!call.uplinkFlushTimer) {
      const delay = this.deps.uplinkFlushDelayMs ?? UPLINK_FLUSH_DELAY_MS;
      call.uplinkFlushTimer = setTimeout(() => {
        call.uplinkFlushTimer = null;
        if (this.call === call && !call.ended && !call.uplinkInFlight && call.uplinkQueuedBytes > 0) {
          void this.flushUplink(call);
        }
      }, delay);
    }
  }

  private clearUplinkFlushTimer(call: ActiveRemoteCall): void {
    if (call.uplinkFlushTimer) {
      clearTimeout(call.uplinkFlushTimer);
      call.uplinkFlushTimer = null;
    }
  }

  private clearUplink(call: ActiveRemoteCall): void {
    this.clearUplinkFlushTimer(call);
    call.uplinkQueue.length = 0;
    call.uplinkQueuedBytes = 0;
  }

  private async flushUplink(call: ActiveRemoteCall, force = false): Promise<void> {
    while (call.uplinkInFlight) {
      if (!force || this.call !== call || call.ended) return;
      await new Promise<void>((resolve) => {
        call.uplinkIdleWaiters.push(resolve);
      });
    }
    this.clearUplinkFlushTimer(call);
    if (
      this.call !== call ||
      call.ended ||
      call.muted ||
      call.dictationSuspended ||
      call.reconnecting ||
      call.uplinkQueuedBytes === 0
    ) {
      return;
    }
    call.uplinkInFlight = true;
    try {
      while (
        this.call === call &&
        !call.ended &&
        !call.muted &&
        !call.dictationSuspended &&
        !call.reconnecting &&
        call.uplinkQueuedBytes > 0
      ) {
        const chunks = call.uplinkQueue.splice(0);
        const total = call.uplinkQueuedBytes;
        call.uplinkQueuedBytes = 0;
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const transport = this.deps.getTransport();
        if (!transport) {
          this.failActiveCall(call, 'host_offline', false);
          return;
        }
        for (let pos = 0; pos < merged.byteLength; pos += REMOTE_VOICE_CALL_AUDIO_MAX_BYTES) {
          if (
            this.call !== call ||
            call.ended ||
            call.muted ||
            call.dictationSuspended ||
            call.reconnecting
          ) {
            return;
          }
          const slice = merged.subarray(
            pos,
            Math.min(merged.byteLength, pos + REMOTE_VOICE_CALL_AUDIO_MAX_BYTES),
          );
          if (!slice.byteLength) continue;
          try {
            await this.invokeRemote(transport, call.deviceId, {
              op: 'audio',
              callId: call.callId,
              inputGeneration: call.inputGeneration,
              pcmBase64: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64'),
            });
          } catch (error) {
            if (this.call !== call || call.ended) return;
            const kind = classifyRemoteError(error);
            if (kind === 'call_ended') {
              this.failActiveCall(call, 'connection', false);
              return;
            }
            if (kind === 'remote_host_offline') {
              this.failActiveCall(call, 'host_offline', false);
              return;
            }
            return;
          }
        }
      }
    } finally {
      call.uplinkInFlight = false;
      wakeUplinkWaiters(call);
    }
  }

  private startKeepalive(call: ActiveRemoteCall): void {
    if (call.pingTimer) clearInterval(call.pingTimer);
    const intervalMs = this.deps.pingIntervalMs ?? REMOTE_VOICE_CALL_PING_INTERVAL_MS;
    let consecutiveFailures = 0;
    let pingInFlight = false;
    call.pingTimer = setInterval(async () => {
      if (this.call !== call || call.ended || pingInFlight) return;
      const transport = this.deps.getTransport();
      if (!transport) {
        this.failActiveCall(call, 'host_offline', false);
        return;
      }
      pingInFlight = true;
      try {
        await this.invokeRemote(transport, call.deviceId, { op: 'ping', callId: call.callId });
        consecutiveFailures = 0;
      } catch (error) {
        if (this.call !== call || call.ended) return;
        const kind = classifyRemoteError(error);
        if (kind === 'call_ended') {
          this.failActiveCall(call, 'connection', false);
        } else if (kind === 'remote_host_offline') {
          this.failActiveCall(call, 'host_offline', false);
        } else if (++consecutiveFailures >= MAX_CONSECUTIVE_PING_FAILURES) {
          this.failActiveCall(call, 'connection', true);
        }
      } finally {
        pingInFlight = false;
      }
    }, intervalMs);
  }

  private handlePushPayload(call: ActiveRemoteCall, payload: RemoteVoiceCallPushPayload): void {
    const ev = payload.event;
    const inputGeneration = payload.inputGeneration ?? call.inputGeneration;
    switch (ev.type) {
      case 'call-record': {
        const record = readVoiceCallRecord(ev.record);
        if (!record) return;
        this.emit(call, { type: 'call-record', record }, inputGeneration);
        return;
      }
      case 'draft':
        this.emit(call, { type: 'draft', text: ev.text }, inputGeneration);
        return;
      case 'utterance':
        this.emit(call, { type: 'utterance', id: ev.id, text: ev.text }, inputGeneration);
        return;
      case 'realtime-input-start':
        this.emit(call, { type: 'realtime-input-start', itemId: ev.itemId }, inputGeneration);
        return;
      case 'realtime-utterance':
        this.emit(
          call,
          {
            type: 'realtime-utterance',
            itemId: ev.itemId,
            text: ev.text,
            question: ev.question,
          },
          inputGeneration,
        );
        return;
      case 'realtime-thinking':
        this.emit(call, { type: 'realtime-thinking' }, inputGeneration);
        return;
      case 'realtime-interrupt':
        this.clearSpeechStreams(call);
        this.emit(
          call,
          { type: 'realtime-interrupt', throughResponse: ev.throughResponse },
          inputGeneration,
        );
        return;
      case 'realtime-audio-chunk': {
        const pcm = decodeBase64Pcm(ev.pcmBase64);
        let stream = call.speechStreams.get(ev.itemId);
        if (!stream) {
          if (pcm.byteLength === 0 && ev.done) return;
          while (call.speechStreams.size >= MAX_SPEECH_STREAMS) {
            const oldestKey = call.speechStreams.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = call.speechStreams.get(oldestKey);
            call.speechStreams.delete(oldestKey);
            if (oldest) {
              oldest.done = true;
              oldest.chunks.length = 0;
              oldest.queuedBytes = 0;
              wakeStream(oldest);
            }
          }
          stream = { chunks: [], queuedBytes: 0, done: false, waiters: [] };
          call.speechStreams.set(ev.itemId, stream);
          if (pcm.byteLength > 0) {
            stream.chunks.push(pcm);
            stream.queuedBytes += pcm.byteLength;
          }
          stream.done = ev.done;
          this.emit(
            call,
            { type: 'realtime-audio', itemId: ev.itemId, sampleRate: ev.sampleRate },
            inputGeneration,
          );
          return;
        }
        if (pcm.byteLength > 0 && stream.queuedBytes + pcm.byteLength <= MAX_SPEECH_STREAM_BYTES) {
          stream.chunks.push(pcm);
          stream.queuedBytes += pcm.byteLength;
        }
        if (ev.done) stream.done = true;
        wakeStream(stream);
        return;
      }
      case 'realtime-reconnecting':
        call.reconnecting = true;
        this.clearUplink(call);
        this.clearSpeechStreams(call);
        this.detachAudioGate(call);
        this.emit(
          call,
          {
            type: 'realtime-reconnecting',
            attempt: ev.attempt,
            maxAttempts: ev.maxAttempts,
          },
          inputGeneration,
        );
        return;
      case 'realtime-reconnected':
        call.reconnecting = false;
        if (!call.muted && !call.dictationSuspended) {
          this.attachAudioGate(call);
        }
        this.emit(call, { type: 'realtime-reconnected' }, inputGeneration);
        return;
      case 'realtime-model':
        this.emit(
          call,
          { type: 'realtime-model', ...(ev.serverModel ? { serverModel: ev.serverModel } : {}) },
          inputGeneration,
        );
        return;
      case 'speaker-filtered':
        this.emit(call, { type: 'speaker-filtered' }, inputGeneration);
        return;
      case 'error':
        this.failActiveCall(call, ev.text || 'connection', call.started);
        return;
      case 'ended':
        this.teardownCall(call, false);
        this.deps.emit(call.sender, {
          callId: call.callId,
          inputGeneration,
          event: { type: 'ended' },
        });
        return;
    }
  }

  private emit(
    call: ActiveRemoteCall,
    event: VoiceConversationEvent['event'],
    inputGeneration = call.inputGeneration,
  ): void {
    this.deps.emit(call.sender, {
      callId: call.callId,
      inputGeneration,
      event,
    });
  }

  private failActiveCall(call: ActiveRemoteCall, errorText: string, notifyHost: boolean): void {
    if (this.call !== call || call.ended) return;
    const inputGeneration = call.inputGeneration;
    this.teardownCall(call, notifyHost);
    this.deps.emit(call.sender, {
      callId: call.callId,
      inputGeneration,
      event: { type: 'error', text: errorText },
    });
  }

  private clearSpeechStreams(call: ActiveRemoteCall): void {
    for (const stream of call.speechStreams.values()) {
      stream.done = true;
      stream.chunks.length = 0;
      stream.queuedBytes = 0;
      wakeStream(stream);
    }
    call.speechStreams.clear();
  }

  private teardownCall(call: ActiveRemoteCall, notifyHost: boolean): void {
    if (call.ended) return;
    call.ended = true;
    if (this.call === call) this.call = null;
    if (call.pingTimer) {
      clearInterval(call.pingTimer);
      call.pingTimer = null;
    }
    this.clearUplink(call);
    wakeUplinkWaiters(call);
    this.detachAudioGate(call);
    this.clearSpeechStreams(call);
    call.unsubEvent?.();
    call.unsubEvent = null;
    call.unsubPush?.();
    call.unsubPush = null;
    call.unsubSession?.();
    call.unsubSession = null;
    this.lease.release(call.leaseId);
    if (notifyHost) {
      void this.sendEndBestEffort(call);
    }
  }

  private async sendEndBestEffort(call: ActiveRemoteCall): Promise<void> {
    const transport = this.deps.getTransport();
    if (!transport) return;
    await transport
      .invoke(call.deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId: call.callId }])
      .catch(() => undefined);
  }
}
