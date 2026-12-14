import WebSocket from 'ws';
import type { ClientRequest, IncomingMessage } from 'node:http';
import {
  buildOpenAiTranscriptionPrompt,
  buildQwenAsrCorpusText,
  isUnsupportedOpenAiRealtimePromptError,
  supportsOpenAiRealtimeTranscriptionPrompt,
  type AsrEvent,
  type AsrProvider,
  type AsrRecognitionHints,
  type AudioTrace,
} from '@cindy/voice-input-core';
import type { VoiceInputRealtimeProtocolProfile } from '../../shared/voiceInputAsrProfiles.js';
import { createLogger } from '../logger.js';
import { createOutboundHttpAgent } from '../maker-host/outbound-fetch.desktop.js';
import type { CindyVoiceAsrConnection } from './CindyVoiceSessionClient.js';
import { openAiLanguageCode } from './language.js';
import { describeAsrHandshakeTraceId, describeAsrWebSocketTarget } from './voiceInputAsrConfig.js';
import { isVoiceInputStartRateLimited } from './voiceInputStartError.js';
import {
  VoiceInputSessionRecorder,
  isVoiceInputRecordingEnabled,
  makeRecorderSessionId,
} from './VoiceInputSessionRecorder.js';

export type RealtimeAsrWebSocketProviderOptions = {
  accessTokenProvider: () => Promise<string | null>;
  connectionProvider?: () => Promise<CindyVoiceAsrConnection>;
  proxyHintUrl?: string;
  sourceLanguage?: string;
  recognitionHints?: AsrRecognitionHints;
  model?: string;
  realtimeUrl?: string;
  extraHeaders?: Record<string, string>;
  credentialCacheKey?: string;
  pcmSampleRate?: number;
  protocolProfile?: VoiceInputRealtimeProtocolProfile;
  providerKind?: string;
  connectTimeoutMs?: number;
  missingCredentialMessage?: string;
  errorFallbackMessage?: string;
  redactUpstreamErrors?: boolean;
  onAuthorizationRejected?: (accessToken: string) => void;
};

const OPENAI_REALTIME_TRANSCRIPTION_URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
const OPENAI_REALTIME_WHISPER_MODEL = 'gpt-realtime-whisper';
const DEFAULT_REALTIME_PCM_SAMPLE_RATE = 24_000;
const CONNECT_TIMEOUT_MS = 5_000;
const FLUSH_TIMEOUT_MS = 4_000;
const MIN_COMMIT_AUDIO_MS = 100;
const QWEN_SERVER_VAD_THRESHOLD = 0.0;
const QWEN_SERVER_VAD_SILENCE_DURATION_MS = 400;
const APPEND_QUEUE_LOG_THROTTLE_MS = 2_000;
const MAX_REPLAY_BUFFER_MS = 60_000;
const RECOVER_TIMEOUT_MS = 8_000;
const KEEPALIVE_PING_INTERVAL_MS = 25_000;
const KEEPALIVE_PONG_TIMEOUT_MS = 8_000;
const PARTIAL_CONFIRMATION_LATENCY_MS = 1_500;
const TRANSPORT_HEALTH_LOG_INTERVAL_MS = 5_000;
const log = createLogger('voice-input:realtime-asr-websocket');

type WarmRealtimeSession = {
  socket: WebSocket;
  connectionKey: string;
  credentialCacheKey: string;
  model: string;
  languageCode: string | undefined;
  hintsFingerprint: string;
  pcmSampleRate: number;
  protocolProfile: VoiceInputRealtimeProtocolProfile;
  createdAt: number;
  ready: boolean;
  promptFallbackActive: boolean;
  readyPromise: Promise<void>;
  detach: () => void;
  close: () => void;
};

type TakenWarmRealtimeSession = {
  socket: WebSocket;
  needsSessionUpdate: boolean;
  promptFallbackActive: boolean;
  ageMs: number;
};

let warmRealtimeSession: WarmRealtimeSession | null = null;
let warmRealtimeSessionGeneration = 0;
const inFlightWarmPrewarms = new Map<string, Promise<void>>();
let warmPrewarmChain: Promise<void> = Promise.resolve();

export function invalidatePrewarmedRealtimeAsrWebSocketSession(): void {
  warmRealtimeSessionGeneration += 1;
  inFlightWarmPrewarms.clear();
  warmRealtimeSession?.close();
  warmRealtimeSession = null;
}

type RealtimeConnectionConfig = {
  realtimeUrl: string;
  extraHeaders: Record<string, string>;
  connectionKey: string;
};

function resolveRealtimeConnectionConfig(options: RealtimeAsrWebSocketProviderOptions): RealtimeConnectionConfig {
  const realtimeUrl = options.realtimeUrl ?? OPENAI_REALTIME_TRANSCRIPTION_URL;
  const extraHeaders = normalizeExtraHeaders(options.extraHeaders);
  return {
    realtimeUrl,
    extraHeaders,
    connectionKey: realtimeConnectionKey(realtimeUrl, extraHeaders),
  };
}

function normalizeExtraHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return {};
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const headerName = key.trim();
    const headerValue = value.trim();
    if (!headerName || !headerValue) continue;
    normalized[headerName] = headerValue;
  }
  return normalized;
}

function realtimeConnectionKey(realtimeUrl: string, extraHeaders: Record<string, string>): string {
  const headerKey = Object.entries(extraHeaders)
    .map(([key, value]) => `${key.toLowerCase()}=${value}`)
    .sort()
    .join('&');
  return `${realtimeUrl}::${headerKey}`;
}

function realtimeHeaders(accessToken: string, extraHeaders: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    ...extraHeaders,
  };
}

function realtimeHintsFingerprint(
  model: string,
  protocolProfile: VoiceInputRealtimeProtocolProfile,
  hints: AsrRecognitionHints | undefined,
): string {
  if (protocolProfile === 'qwen-asr-server-vad') {
    return buildQwenAsrCorpusText(hints) ?? '';
  }
  return supportsOpenAiRealtimeTranscriptionPrompt(model)
    ? (buildOpenAiTranscriptionPrompt(hints) ?? '')
    : '';
}

function warmConfigKey(
  connectionKey: string,
  credentialCacheKey: string,
  model: string,
  languageCode: string | undefined,
  hintsFingerprint: string,
  pcmSampleRate: number,
  protocolProfile: VoiceInputRealtimeProtocolProfile,
): string {
  return `${connectionKey}::credential-${credentialCacheKey}::${model}::${languageCode ?? ''}::hints-${hintsFingerprint}::pcm-${pcmSampleRate}::${protocolProfile}`;
}

function isExistingWarmMatch(
  existing: WarmRealtimeSession | null,
  connectionKey: string,
  credentialCacheKey: string,
  model: string,
  languageCode: string | undefined,
  hintsFingerprint: string,
  pcmSampleRate: number,
  protocolProfile: VoiceInputRealtimeProtocolProfile,
): boolean {
  if (!existing) return false;
  if (existing.connectionKey !== connectionKey) return false;
  if (existing.credentialCacheKey !== credentialCacheKey) return false;
  if (existing.model !== model) return false;
  if (existing.languageCode !== languageCode) return false;
  if (existing.hintsFingerprint !== hintsFingerprint) return false;
  if (existing.pcmSampleRate !== pcmSampleRate) return false;
  if (existing.protocolProfile !== protocolProfile) return false;
  if (existing.socket.readyState === WebSocket.CLOSING) return false;
  if (existing.socket.readyState === WebSocket.CLOSED) return false;
  return true;
}

export function prewarmRealtimeAsrWebSocketSession(options: RealtimeAsrWebSocketProviderOptions): Promise<void> {
  const generation = warmRealtimeSessionGeneration;
  const model = options.model ?? OPENAI_REALTIME_WHISPER_MODEL;
  const sourceLanguage = options.sourceLanguage ?? 'auto';
  const languageCode = openAiLanguageCode(sourceLanguage);
  const pcmSampleRate = options.pcmSampleRate ?? DEFAULT_REALTIME_PCM_SAMPLE_RATE;
  const protocolProfile = options.protocolProfile ?? 'openai-transcription-manual';
  const hintsFingerprint = realtimeHintsFingerprint(model, protocolProfile, options.recognitionHints);
  const credentialCacheKey = options.credentialCacheKey ?? '';
  const connection = resolveRealtimeConnectionConfig(options);
  const configKey = warmConfigKey(
    connection.connectionKey,
    credentialCacheKey,
    model,
    languageCode,
    hintsFingerprint,
    pcmSampleRate,
    protocolProfile,
  );

  if (isExistingWarmMatch(
    warmRealtimeSession,
    connection.connectionKey,
    credentialCacheKey,
    model,
    languageCode,
    hintsFingerprint,
    pcmSampleRate,
    protocolProfile,
  )) {
    return warmRealtimeSession!.readyPromise.catch(() => undefined);
  }
  const inFlightSameKey = inFlightWarmPrewarms.get(configKey);
  if (inFlightSameKey) return inFlightSameKey;

  const next = warmPrewarmChain.then(async () => {
    if (generation !== warmRealtimeSessionGeneration) return;
    if (isExistingWarmMatch(
      warmRealtimeSession,
      connection.connectionKey,
      credentialCacheKey,
      model,
      languageCode,
      hintsFingerprint,
      pcmSampleRate,
      protocolProfile,
    )) {
      return;
    }
    warmRealtimeSession?.close();
    await createWarmRealtimeSession(
      options,
      connection,
      generation,
      credentialCacheKey,
      model,
      sourceLanguage,
      languageCode,
      hintsFingerprint,
      pcmSampleRate,
      protocolProfile,
    );
  });
  warmPrewarmChain = next.catch(() => undefined);
  inFlightWarmPrewarms.set(configKey, next);
  void next.finally(() => {
    if (inFlightWarmPrewarms.get(configKey) === next) {
      inFlightWarmPrewarms.delete(configKey);
    }
  });
  return next;
}

function takeWarmRealtimeSession(
  connectionKey: string,
  credentialCacheKey: string,
  model: string,
  sourceLanguage: string,
  hintsFingerprint: string,
  pcmSampleRate: number,
  protocolProfile: VoiceInputRealtimeProtocolProfile,
): TakenWarmRealtimeSession | null {
  const warm = warmRealtimeSession;
  if (!warm) return null;
  if (!warm.ready || warm.socket.readyState !== WebSocket.OPEN) return null;
  if (warm.connectionKey !== connectionKey) {
    warm.close();
    return null;
  }
  if (warm.credentialCacheKey !== credentialCacheKey) {
    warm.close();
    return null;
  }
  if (warm.model !== model) {
    warm.close();
    return null;
  }
  if (warm.pcmSampleRate !== pcmSampleRate) {
    warm.close();
    return null;
  }
  if (warm.protocolProfile !== protocolProfile) {
    warm.close();
    return null;
  }
  warmRealtimeSession = null;
  warm.detach();
  const languageCode = openAiLanguageCode(sourceLanguage);
  return {
    socket: warm.socket,
    needsSessionUpdate:
      warm.languageCode !== languageCode
      || (!warm.promptFallbackActive && warm.hintsFingerprint !== hintsFingerprint),
    promptFallbackActive: warm.promptFallbackActive,
    ageMs: Date.now() - warm.createdAt,
  };
}

function createWarmRealtimeSession(
  options: RealtimeAsrWebSocketProviderOptions,
  connection: RealtimeConnectionConfig,
  generation: number,
  credentialCacheKey: string,
  model: string,
  sourceLanguage: string,
  languageCode: string | undefined,
  hintsFingerprint: string,
  pcmSampleRate: number,
  protocolProfile: VoiceInputRealtimeProtocolProfile,
): Promise<void> {
  const readyPromise: Promise<void> = (async (): Promise<void> => {
    const accessToken = await options.accessTokenProvider();
    if (!accessToken) return;
    if (generation !== warmRealtimeSessionGeneration) return;

    const wsAgent = await createOutboundHttpAgent(connection.realtimeUrl);
    if (generation !== warmRealtimeSessionGeneration) return;

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(connection.realtimeUrl, {
        headers: realtimeHeaders(accessToken, connection.extraHeaders),
        agent: wsAgent,
      });
      let settled = false;
      let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
      let pongTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => rejectOnce(new Error('prewarm realtime session timed out')), RECOVER_TIMEOUT_MS);

      const clearPongTimeout = (): void => {
        if (pongTimeoutTimer !== undefined) clearTimeout(pongTimeoutTimer);
        pongTimeoutTimer = undefined;
      };
      const clearKeepAlive = (): void => {
        if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer);
        keepAliveTimer = undefined;
        clearPongTimeout();
      };
      const cleanup = (): void => {
        clearKeepAlive();
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('message', onMessage);
        socket.off('pong', onPong);
        socket.off('close', onClose);
        socket.off('error', onError);
      };
      const detach = (): void => {
        cleanup();
      };
      const close = (): void => {
        if (!settled) {
          settled = true;
          if (warmRealtimeSession?.socket === socket) warmRealtimeSession = null;
          clearKeepAlive();
          clearTimeout(timer);
          socket.off('open', onOpen);
          socket.off('message', onMessage);
          socket.off('pong', onPong);
          reject(new Error('prewarm realtime session invalidated'));
        } else {
          clearKeepAlive();
          clearTimeout(timer);
        }
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close();
        } else {
          cleanup();
        }
      };
      const rejectOnce = (error: Error): void => {
        if (settled) return;
        settled = true;
        if (warmRealtimeSession?.socket === socket) warmRealtimeSession = null;
        cleanup();
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          if (socket.readyState === WebSocket.CONNECTING) socket.on('error', () => undefined);
          socket.terminate();
        }
        reject(error);
      };
      const resolveOnce = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.on('pong', onPong);
        socket.on('close', onClose);
        socket.on('error', onError);
        startKeepAlive();
        resolve();
      };
      const startKeepAlive = (): void => {
        clearKeepAlive();
        keepAliveTimer = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          try {
            socket.ping();
            clearPongTimeout();
            pongTimeoutTimer = setTimeout(() => {
              log.debug('prewarm keepalive pong timeout, closing warm socket');
              if (warmRealtimeSession?.socket === socket) warmRealtimeSession = null;
              close();
            }, KEEPALIVE_PONG_TIMEOUT_MS);
          } catch (error) {
            log.debug('prewarm keepalive ping failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }, KEEPALIVE_PING_INTERVAL_MS);
      };
      let lastSessionUpdateIncludedPrompt = false;
      let promptFallbackAttempted = false;
      let promptFallbackActive = false;
      const sendWarmSessionUpdate = (omitPrompt: boolean): boolean => {
        if (socket.readyState !== WebSocket.OPEN) return false;
        const hints = protocolProfile === 'openai-transcription-manual' && omitPrompt
          ? undefined
          : options.recognitionHints;
        const message = buildSessionUpdateMessage(
          model,
          sourceLanguage,
          pcmSampleRate,
          protocolProfile,
          hints,
        );
        lastSessionUpdateIncludedPrompt =
          protocolProfile === 'openai-transcription-manual'
          && sessionUpdateIncludesOpenAiPrompt(message);
        socket.send(JSON.stringify(message));
        return true;
      };
      const onOpen = (): void => {
        sendWarmSessionUpdate(false);
      };
      const onPong = (): void => {
        clearPongTimeout();
      };
      const onMessage = (data: WebSocket.RawData): void => {
        let event: unknown;
        try {
          event = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (!isRecord(event) || typeof event.type !== 'string') return;
        if (event.type === 'session.updated') {
          const warm = warmRealtimeSession;
          if (warm?.socket === socket) {
            warm.ready = true;
            warm.promptFallbackActive = promptFallbackActive;
          }
          log.debug('prewarmed realtime session ready', {
            model,
            languageCode,
            elapsedMs: Date.now() - (warm?.createdAt ?? Date.now()),
          });
          resolveOnce();
        } else if (event.type === 'error') {
          const errorPayload = isRecord(event.error)
            ? event.error
            : (typeof event.message === 'string' ? event.message : undefined);
          if (
            !settled
            && protocolProfile === 'openai-transcription-manual'
            && lastSessionUpdateIncludedPrompt
            && !promptFallbackAttempted
            && isUnsupportedOpenAiRealtimePromptError(errorPayload)
          ) {
            promptFallbackAttempted = true;
            promptFallbackActive = true;
            lastSessionUpdateIncludedPrompt = false;
            log.warn('prewarm realtime session rejected transcription prompt; retrying without prompt', {
              model,
            });
            if (sendWarmSessionUpdate(true)) {
              return;
            }
          }
          rejectOnce(new Error(realtimeErrorMessage(
            event,
            options.errorFallbackMessage ?? 'OpenAI realtime transcription failed.',
            options.redactUpstreamErrors,
          )));
        }
      };
      const onClose = (): void => {
        if (warmRealtimeSession?.socket === socket) warmRealtimeSession = null;
        if (!settled) rejectOnce(new Error('prewarm realtime session closed before ready'));
        else cleanup();
      };
      const onError = (error: Error): void => {
        log.debug('prewarm realtime session failed', { error: error.message });
        if (settled) {
          if (warmRealtimeSession?.socket === socket) warmRealtimeSession = null;
          cleanup();
          return;
        }
        rejectOnce(error);
      };

      if (generation !== warmRealtimeSessionGeneration) {
        settled = true;
        cleanup();
        socket.on('error', () => undefined);
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close();
        }
        resolve();
        return;
      }
      const nextWarmSession: WarmRealtimeSession = {
        socket,
        connectionKey: connection.connectionKey,
        credentialCacheKey,
        model,
        languageCode,
        hintsFingerprint,
        pcmSampleRate,
        protocolProfile,
        createdAt: Date.now(),
        ready: false,
        promptFallbackActive: false,
        readyPromise,
        detach,
        close,
      };
      socket.on('open', onOpen);
      socket.on('message', onMessage);
      socket.on('pong', onPong);
      socket.on('close', onClose);
      socket.on('error', onError);
      if (generation !== warmRealtimeSessionGeneration) {
        close();
        return;
      }
      warmRealtimeSession = nextWarmSession;
    });
  })().catch((error) => {
    log.debug('prewarm realtime session unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return readyPromise;
}

export function buildSessionUpdateMessage(
  model: string,
  sourceLanguage: string,
  pcmSampleRate = DEFAULT_REALTIME_PCM_SAMPLE_RATE,
  protocolProfile: VoiceInputRealtimeProtocolProfile = 'openai-transcription-manual',
  recognitionHints?: AsrRecognitionHints,
): Record<string, unknown> {
  const language = openAiLanguageCode(sourceLanguage);
  if (protocolProfile === 'qwen-asr-server-vad') {
    const corpusText = buildQwenAsrCorpusText(recognitionHints);
    return {
      event_id: buildRealtimeEventId('session_update'),
      type: 'session.update',
      session: {
        modalities: ['text'],
        input_audio_format: 'pcm',
        sample_rate: pcmSampleRate,
        input_audio_transcription: {
          ...(language ? { language } : {}),
          ...(corpusText ? { corpus: { text: corpusText } } : {}),
        },
        turn_detection: {
          type: 'server_vad',
          threshold: QWEN_SERVER_VAD_THRESHOLD,
          silence_duration_ms: QWEN_SERVER_VAD_SILENCE_DURATION_MS,
        },
      },
    };
  }
  const prompt = supportsOpenAiRealtimeTranscriptionPrompt(model)
    ? buildOpenAiTranscriptionPrompt(recognitionHints)
    : undefined;
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: pcmSampleRate },
          transcription: {
            model,
            ...(language ? { language } : {}),
            ...(prompt ? { prompt } : {}),
          },
          turn_detection: null,
        },
      },
    },
  };
}

function buildAppendAudioMessage(
  audioBase64: string,
  protocolProfile: VoiceInputRealtimeProtocolProfile,
): Record<string, unknown> {
  return {
    ...(protocolProfile === 'qwen-asr-server-vad' ? { event_id: buildRealtimeEventId('append') } : {}),
    type: 'input_audio_buffer.append',
    audio: audioBase64,
  };
}

function buildFinishSessionMessage(protocolProfile: VoiceInputRealtimeProtocolProfile): Record<string, unknown> {
  return {
    ...(protocolProfile === 'qwen-asr-server-vad' ? { event_id: buildRealtimeEventId('finish') } : {}),
    type: 'session.finish',
  };
}

function realtimeUrlOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function buildRealtimeEventId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

export class RealtimeAsrWebSocketProvider implements AsrProvider {
  private readonly accessTokenProvider: () => Promise<string | null>;
  private readonly connectionProvider?: () => Promise<CindyVoiceAsrConnection>;
  private readonly proxyHintUrl?: string;
  private readonly sourceLanguage: string;
  private readonly recognitionHints?: AsrRecognitionHints;
  private readonly hintsFingerprint: string;
  private readonly model: string;
  private readonly realtimeUrl: string;
  private activeRealtimeUrl: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly connectionKey: string;
  private readonly credentialCacheKey: string;
  private readonly pcmSampleRate: number;
  private readonly protocolProfile: VoiceInputRealtimeProtocolProfile;
  private readonly providerKind: string;
  private readonly connectTimeoutMs: number;
  private readonly missingCredentialMessage: string;
  private readonly errorFallbackMessage: string;
  private readonly redactUpstreamErrors: boolean;
  private readonly onAuthorizationRejected?: (accessToken: string) => void;
  private socket?: WebSocket;
  private callback: (event: AsrEvent) => void = () => {};
  private connected = false;
  private sessionReady = false;
  private promptFallbackActive = false;
  private lastSessionUpdateIncludedPrompt = false;
  private promptFallbackAttemptedForConnection = false;
  private bufferedMs = 0;
  private pendingCommitCount = 0;
  private flushResolvers: Array<() => void> = [];
  private startResolve?: () => void;
  private startReject?: (error: Error) => void;
  private itemOrder: string[] = [];
  private partialsByItem = new Map<string, string>();
  private finalsByItem = new Map<string, string>();
  private intentionalClose = false;
  private queuedAppendCount = 0;
  private queuedAppendMs = 0;
  private lastQueueLogAt = 0;
  private keepAliveTimer?: ReturnType<typeof setInterval>;
  private pongTimeoutTimer?: ReturnType<typeof setTimeout>;
  private unconfirmedAudio: Array<{ pcm: Buffer; durationMs: number; addedAt: number }> = [];
  private unconfirmedAudioMs = 0;
  private inRecovery = false;
  private recoveryPromise?: Promise<void>;
  private stopRequested = false;
  private sentChunkCount = 0;
  private sentAudioMs = 0;
  private inboundMsgCount = 0;
  private lastInboundType: string | undefined;
  private lastInboundAt = 0;
  private lastSendAt = 0;
  private serverVadFinishRequested = false;
  private healthLogTimer?: ReturnType<typeof setInterval>;
  private inboundTypesSeenThisSession = new Set<string>();
  private readonly recorder: VoiceInputSessionRecorder | null;

  constructor(options: RealtimeAsrWebSocketProviderOptions) {
    this.accessTokenProvider = options.accessTokenProvider;
    this.connectionProvider = options.connectionProvider;
    this.proxyHintUrl = options.proxyHintUrl;
    this.onAuthorizationRejected = options.onAuthorizationRejected;
    this.sourceLanguage = options.sourceLanguage ?? 'auto';
    this.recognitionHints = options.recognitionHints;
    this.model = options.model ?? OPENAI_REALTIME_WHISPER_MODEL;
    this.pcmSampleRate = options.pcmSampleRate ?? DEFAULT_REALTIME_PCM_SAMPLE_RATE;
    this.protocolProfile = options.protocolProfile ?? 'openai-transcription-manual';
    this.hintsFingerprint = realtimeHintsFingerprint(
      this.model,
      this.protocolProfile,
      options.recognitionHints,
    );
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    const connection = resolveRealtimeConnectionConfig(options);
    this.realtimeUrl = connection.realtimeUrl;
    this.activeRealtimeUrl = connection.realtimeUrl;
    this.extraHeaders = connection.extraHeaders;
    this.connectionKey = connection.connectionKey;
    this.credentialCacheKey = options.credentialCacheKey ?? '';
    this.providerKind = options.providerKind ?? 'openai-realtime-whisper';
    this.missingCredentialMessage =
      options.missingCredentialMessage ?? 'Codex ChatGPT login is required for realtime voice input.';
    this.errorFallbackMessage = options.errorFallbackMessage ?? 'OpenAI realtime transcription failed.';
    this.redactUpstreamErrors = options.redactUpstreamErrors === true;
    this.recorder = isVoiceInputRecordingEnabled()
      ? new VoiceInputSessionRecorder(makeRecorderSessionId())
      : null;
    if (this.recorder) {
      this.recorder.init({
        providerKind: this.providerKind,
        model: this.model,
        sourceLanguage: this.sourceLanguage,
        startedAtIso: new Date().toISOString(),
        redactSensitiveWs: this.redactUpstreamErrors,
      });
      log.info('voice input session recording enabled', {
        sessionId: this.recorder.sessionId,
      });
    }
  }

  get endpointing(): 'manual' | 'acoustic' {
    return this.protocolProfile === 'qwen-asr-server-vad' ? 'acoustic' : 'manual';
  }

  private readonly itemEndpoints = new Map<string, {
    turnEnd: 'acoustic' | 'manual'; audioEndMs?: number;
  }>();
  private audioClockAligned = true;

  private segmentCallback?: (segment: import('@cindy/voice-input-core').AsrSegment) => void;

  onSegment(callback: (segment: import('@cindy/voice-input-core').AsrSegment) => void): void {
    this.segmentCallback = callback;
  }

  commitUtterance(): void {
    if (this.protocolProfile === 'openai-transcription-manual') this.commitBufferedAudio('utterance');
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.callback = callback;
  }

  async start(options?: { recovering?: boolean }): Promise<void> {
    if (!options?.recovering) this.stopRequested = false;
    const hintedOrigin = this.proxyHintUrl ? realtimeUrlOrigin(this.proxyHintUrl) : null;
    const hintedAgentPromise = this.connectionProvider && this.proxyHintUrl
      ? createOutboundHttpAgent(this.proxyHintUrl).catch(() => undefined)
      : null;
    const dynamicConnection = this.connectionProvider
      ? await this.connectionProvider()
      : null;
    if (this.stopRequested) throw new Error('Realtime ASR connection stopped.');
    const accessToken = dynamicConnection?.authorizationToken ?? await this.accessTokenProvider();
    if (!accessToken) throw new Error(this.missingCredentialMessage);
    const realtimeUrl = dynamicConnection?.websocketUrl ?? this.realtimeUrl;
    this.activeRealtimeUrl = realtimeUrl;
    this.resetTranscriptState();

    const warm = dynamicConnection ? null : takeWarmRealtimeSession(
      this.connectionKey,
      this.credentialCacheKey,
      this.model,
      this.sourceLanguage,
      this.hintsFingerprint,
      this.pcmSampleRate,
      this.protocolProfile,
    );
    if (warm) {
      const socket = warm.socket;
      this.socket = socket;
      this.promptFallbackActive = warm.promptFallbackActive;
      this.attachSocketHandlers(socket);
      this.connected = true;
      this.startKeepAlive();
      this.startHealthLog();
      log.debug('using prewarmed realtime session', {
        ageMs: warm.ageMs,
        needsSessionUpdate: warm.needsSessionUpdate,
      });
      if (!warm.needsSessionUpdate) {
        this.sessionReady = true;
        this.callback({ type: 'connected', at: Date.now() });
        return;
      }
      await this.waitForSessionReady(socket, () => this.sendSessionUpdate());
      return;
    }

    const canReuseHint = hintedAgentPromise !== null
      && hintedOrigin !== null
      && realtimeUrlOrigin(realtimeUrl) === hintedOrigin;
    const wsAgent = canReuseHint
      ? await hintedAgentPromise
      : await createOutboundHttpAgent(realtimeUrl);
    if (this.stopRequested) throw new Error('Realtime ASR connection stopped.');
    const socket = new WebSocket(realtimeUrl, {
      headers: realtimeHeaders(accessToken, {
        ...this.extraHeaders,
        ...dynamicConnection?.headers,
      }),
      agent: wsAgent,
    });
    if (dynamicConnection?.onUpgradeResponse) {
      socket.once('upgrade', (response) => {
        dynamicConnection.onUpgradeResponse?.(response.headers);
      });
    }
    this.socket = socket;
    this.attachSocketHandlers(socket);

    const onAuthorizationRejected = this.onAuthorizationRejected;
    await this.waitForSessionReady(socket, () => {
      socket.once('open', () => {
        this.connected = true;
        this.startKeepAlive();
        this.startHealthLog();
        this.sendSessionUpdate();
      });
    }, dynamicConnection || !onAuthorizationRejected
      ? undefined
      : () => onAuthorizationRejected(accessToken));
  }

  private attachSocketHandlers(socket: WebSocket): void {
    socket.on('message', (data) => {
      if (this.socket !== socket) return;
      this.handleMessage(data.toString());
    });
    socket.on('pong', () => {
      if (this.socket !== socket) return;
      this.clearPongTimeout();
    });
    socket.on('close', (code, reason) => {
      const isStale = this.socket !== socket;
      log.debug('connection closed', {
        code,
        reason: reason.toString('utf8'),
        intentional: this.intentionalClose,
        isStale,
        pendingCommitCount: this.pendingCommitCount,
        bufferedMs: Math.round(this.bufferedMs),
        queuedAppendCount: this.queuedAppendCount,
        queuedAppendMs: Math.round(this.queuedAppendMs),
      });
      if (isStale) {
        return;
      }
      const wasIntentional = this.intentionalClose;
      this.connected = false;
      this.sessionReady = false;
      this.stopKeepAlive();
      this.startReject?.(new Error('OpenAI realtime transcription connection closed before it was ready.'));
      this.resolveFlushWaiters();
      if (!wasIntentional) {
        this.callback({ type: 'disconnected', at: Date.now() });
      }
    });
    socket.on('error', (error) => {
      const isStale = this.socket !== socket;
      log.warn('connection error', { error: error.message, isStale });
      if (isStale) return;
      this.connected = false;
      this.sessionReady = false;
      this.stopKeepAlive();
      this.callback({ type: 'error', message: error.message, at: Date.now() });
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
      }
    });
  }

  private async waitForSessionReady(
    socket: WebSocket,
    begin: () => void,
    onUnauthorized?: () => void,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(connectTimer);
        socket.off('error', onError);
        socket.off('unexpected-response', onUnexpectedResponse);
        this.startResolve = undefined;
        this.startReject = undefined;
      };
      const fail = (error: Error, terminateSocket: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.socket === socket) {
          this.socket = undefined;
          this.connected = false;
          this.sessionReady = false;
          this.stopKeepAlive();
          this.stopHealthLog();
        }
        if (terminateSocket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
          socket.terminate();
        }
        reject(error);
      };
      const connectTimer = setTimeout(() => {
        log.warn('realtime asr connection timed out before ready', {
          providerKind: this.providerKind,
          timeoutMs: this.connectTimeoutMs,
        });
        fail(new Error(`Realtime ASR connection timed out after ${this.connectTimeoutMs}ms`), true);
      }, this.connectTimeoutMs);
      const onError = (error: Error): void => {
        fail(error, false);
      };
      const onUnexpectedResponse = (_request: ClientRequest, response: IncomingMessage): void => {
        response.resume();
        const statusCode = response.statusCode ?? 'unknown';
        if (statusCode === 401) onUnauthorized?.();
        if (this.redactUpstreamErrors) {
          const statusSuffix = typeof statusCode === 'number' ? ` (HTTP ${statusCode})` : '';
          const handshakeError = new Error(`${this.errorFallbackMessage}${statusSuffix}`);
          if (statusCode === 429 && this.connectionProvider) {
            Object.assign(handshakeError, { code: 'RATE_LIMITED', statusCode: 429 });
          }
          fail(handshakeError, true);
          return;
        }
        const statusMessage = response.statusMessage ? ` ${response.statusMessage}` : '';
        const traceId = describeAsrHandshakeTraceId(response.headers);
        const target = describeAsrWebSocketTarget(this.activeRealtimeUrl);
        const handshakeError = new Error(
          `Realtime ASR handshake failed: HTTP ${statusCode}${statusMessage} (${target}${traceId ? `, ${traceId}` : ''})`,
        );
        if (statusCode === 429 && this.connectionProvider) {
          Object.assign(handshakeError, { code: 'RATE_LIMITED', statusCode: 429 });
        }
        fail(handshakeError, true);
      };
      this.startResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      this.startReject = (error) => {
        fail(error, true);
      };
      socket.once('error', onError);
      socket.once('unexpected-response', onUnexpectedResponse);
      begin();
    });
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    const inputRate = trace?.sampleRate ?? 16_000;
    const durationMs = trace?.durationMs ?? estimatePcmDurationMs(chunk.byteLength, inputRate);

    if (this.recorder) {
      this.recorder.recordAudio(Buffer.from(chunk), inputRate);
    }

    const pcmForProvider = resamplePcm16(Buffer.from(chunk), inputRate, this.pcmSampleRate);
    if (pcmForProvider.length === 0) return;

    this.bufferUnconfirmedAudio(pcmForProvider, durationMs);

    if (!this.connected || !this.sessionReady || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      this.queuedAppendCount += 1;
      this.queuedAppendMs += durationMs;
      const now = Date.now();
      if (now - this.lastQueueLogAt >= APPEND_QUEUE_LOG_THROTTLE_MS) {
        this.lastQueueLogAt = now;
        log.debug('appendAudio queued: socket not ready for live transmission', {
          queuedAppendCount: this.queuedAppendCount,
          queuedAppendMs: Math.round(this.queuedAppendMs),
          unconfirmedAudioMs: Math.round(this.unconfirmedAudioMs),
          connected: this.connected,
          sessionReady: this.sessionReady,
          socketReadyState: this.socket?.readyState,
        });
      }
      return;
    }

    this.sendWs(buildAppendAudioMessage(pcmForProvider.toString('base64'), this.protocolProfile));
    this.bufferedMs += durationMs;
    this.sentChunkCount += 1;
    this.sentAudioMs += durationMs;
    this.lastSendAt = Date.now();
  }

  private sendWs(message: Record<string, unknown>): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    if (this.recorder) {
      this.recorder.recordWs('outbound', message);
    }
    return true;
  }

  private bufferUnconfirmedAudio(pcm: Buffer, durationMs: number): void {
    this.unconfirmedAudio.push({ pcm, durationMs, addedAt: Date.now() });
    this.unconfirmedAudioMs += durationMs;
    while (this.unconfirmedAudioMs > MAX_REPLAY_BUFFER_MS && this.unconfirmedAudio.length > 1) {
      const dropped = this.unconfirmedAudio.shift();
      if (!dropped) break;
      this.unconfirmedAudioMs -= dropped.durationMs;
    }
  }

  private clearUnconfirmedAudio(): void {
    this.unconfirmedAudio = [];
    this.unconfirmedAudioMs = 0;
  }

  private trimUnconfirmedAudioOlderThan(cutoffMs: number): void {
    while (this.unconfirmedAudio.length > 0 && this.unconfirmedAudio[0].addedAt < cutoffMs) {
      const dropped = this.unconfirmedAudio.shift();
      if (!dropped) break;
      this.unconfirmedAudioMs -= dropped.durationMs;
    }
  }

  async flushAudio(): Promise<void> {
    if (this.recoveryPromise) {
      await Promise.race([
        this.recoveryPromise,
        new Promise<void>((resolve) => setTimeout(resolve, RECOVER_TIMEOUT_MS)),
      ]);
    }
    if (this.protocolProfile === 'qwen-asr-server-vad') {
      const finished = this.finishServerVadSession('flush');
      if (!finished) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
        this.flushResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      return;
    }
    const committed = this.commitBufferedAudio('flush');
    if (!committed) return;
    if (this.pendingCommitCount === 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
      this.flushResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    await this.stopSocket({ forRecovery: false });
  }

  private async stopSocket(options: { forRecovery: boolean }): Promise<void> {
    if (!options.forRecovery) this.stopRequested = true;
    const socket = this.socket;
    this.socket = undefined;
    this.connected = false;
    this.sessionReady = false;
    this.intentionalClose = true;
    this.stopKeepAlive();
    this.stopHealthLog();
    if (this.queuedAppendCount > 0) {
      log.debug('session ended with queued audio that was not sent live', {
        queuedAppendCount: this.queuedAppendCount,
        queuedAppendMs: Math.round(this.queuedAppendMs),
      });
    }
    this.resolveFlushWaiters();
    this.startReject?.(new Error('Realtime ASR stopped before the session was ready.'));
    this.startResolve = undefined;
    this.startReject = undefined;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    } else if (socket && socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
    if (!options.forRecovery && this.recoveryPromise) {
      await Promise.race([
        this.recoveryPromise.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, RECOVER_TIMEOUT_MS)),
      ]);
      this.teardownRecoveredSocketAfterStop();
    }
  }

  private teardownRecoveredSocketAfterStop(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.connected = false;
    this.sessionReady = false;
    this.stopKeepAlive();
    this.stopHealthLog();
    this.resolveFlushWaiters();
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    } else if (socket && socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  }

  async dispose(): Promise<void> {
    if (!this.stopRequested) await this.stop();
    this.stopHealthLog();
    if (this.recorder) {
      await this.recorder.finalize({
        sentChunkCountFinal: this.sentChunkCount,
        sentAudioMsFinal: Math.round(this.sentAudioMs),
        queuedAppendCountFinal: this.queuedAppendCount,
        queuedAppendMsFinal: Math.round(this.queuedAppendMs),
        inboundMsgCountFinal: this.inboundMsgCount,
        inboundTypesSeen: Array.from(this.inboundTypesSeenThisSession),
      });
    }
  }

  private sendSessionUpdate(): void {
    const hints = this.protocolProfile === 'openai-transcription-manual' && this.promptFallbackActive
      ? undefined
      : this.recognitionHints;
    const message = buildSessionUpdateMessage(
      this.model,
      this.sourceLanguage,
      this.pcmSampleRate,
      this.protocolProfile,
      hints,
    );
    this.lastSessionUpdateIncludedPrompt =
      this.protocolProfile === 'openai-transcription-manual'
      && sessionUpdateIncludesOpenAiPrompt(message);
    this.sendWs(message);
  }

  private tryFallbackWithoutPrompt(event: Record<string, unknown>): boolean {
    if (this.sessionReady) return false;
    if (this.protocolProfile !== 'openai-transcription-manual') return false;
    if (!this.lastSessionUpdateIncludedPrompt || this.promptFallbackAttemptedForConnection) return false;
    const errorPayload = isRecord(event.error)
      ? event.error
      : (typeof event.message === 'string' ? event.message : undefined);
    if (!isUnsupportedOpenAiRealtimePromptError(errorPayload)) return false;
    this.promptFallbackActive = true;
    this.promptFallbackAttemptedForConnection = true;
    this.lastSessionUpdateIncludedPrompt = false;
    log.warn('realtime asr rejected transcription prompt; retrying session.update without prompt', {
      providerKind: this.providerKind,
      model: this.model,
    });
    return this.sendWs(buildSessionUpdateMessage(
      this.model,
      this.sourceLanguage,
      this.pcmSampleRate,
      this.protocolProfile,
      undefined,
    ));
  }

  private finishServerVadSession(reason: string): boolean {
    if (this.sentAudioMs <= 0 && this.bufferedMs <= 0) return false;
    log.debug('finish server-vad realtime session', {
      reason,
      bufferedMs: Math.round(this.bufferedMs),
      sentAudioMs: Math.round(this.sentAudioMs),
    });
    const sent = this.sendWs(buildFinishSessionMessage(this.protocolProfile));
    if (sent) {
      this.bufferedMs = 0;
      this.serverVadFinishRequested = true;
    }
    return sent;
  }

  private commitBufferedAudio(reason: string): boolean {
    if (this.bufferedMs <= 0) return false;
    if (this.bufferedMs < MIN_COMMIT_AUDIO_MS) {
      log.debug('skip commit: buffered audio too short', { reason, bufferedMs: Math.round(this.bufferedMs) });
      this.bufferedMs = 0;
      return false;
    }
    log.debug('commit input audio buffer', { reason, bufferedMs: Math.round(this.bufferedMs) });
    if (!this.sendWs({ type: 'input_audio_buffer.commit' })) return false;
    this.bufferedMs = 0;
    this.pendingCommitCount += 1;
    return true;
  }

  private handleMessage(raw: string): void {
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(event) || typeof event.type !== 'string') return;
    if (this.recorder) {
      this.recorder.recordWs('inbound', event);
    }
    this.inboundMsgCount += 1;
    this.lastInboundType = event.type;
    this.lastInboundAt = Date.now();
    if (!this.inboundTypesSeenThisSession.has(event.type)) {
      this.inboundTypesSeenThisSession.add(event.type);
      log.debug('inbound message type seen', {
        type: event.type,
        sinceConnectMs: this.lastInboundAt - (this.lastSendAt || this.lastInboundAt),
      });
    }

    switch (event.type) {
      case 'session.updated':
        this.sessionReady = true;
        this.callback({ type: 'connected', at: Date.now() });
        this.startResolve?.();
        break;
      case 'input_audio_buffer.speech_stopped':
        if (this.protocolProfile === 'qwen-asr-server-vad' && typeof event.item_id === 'string') {
          const audioEndMs = this.audioClockAligned
            && typeof event.audio_end_ms === 'number' && Number.isFinite(event.audio_end_ms)
            && event.audio_end_ms >= 0 && event.audio_end_ms <= this.sentAudioMs
            ? event.audio_end_ms : undefined;
          this.itemEndpoints.set(event.item_id, {
            turnEnd: 'acoustic', ...(audioEndMs !== undefined ? { audioEndMs } : {}),
          });
        }
        break;
      case 'input_audio_buffer.committed':
        if (this.protocolProfile === 'openai-transcription-manual' && typeof event.item_id === 'string')
          this.itemEndpoints.set(event.item_id, { turnEnd: 'manual' });
        if (typeof event.item_id === 'string') this.registerItem(event.item_id);
        if (this.protocolProfile === 'qwen-asr-server-vad') this.bufferedMs = 0;
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.handleDelta(event);
        break;
      case 'conversation.item.input_audio_transcription.text':
        this.handleText(event);
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this.handleCompleted(event);
        break;
      case 'conversation.item.input_audio_transcription.failed':
        {
          const message = realtimeErrorMessage(
            event,
            this.errorFallbackMessage,
            this.redactUpstreamErrors,
          );
          this.callback({ type: 'error', message, at: Date.now() });
          this.resolveFlushWaiters();
        }
        break;
      case 'error':
        {
          const upstreamMessage = realtimeErrorMessage(event, this.errorFallbackMessage);
          if (this.isNonFatalServerVadFinishError(upstreamMessage)) {
            log.debug('ignore non-fatal server-vad finish error', {
              message: this.redactUpstreamErrors ? this.errorFallbackMessage : upstreamMessage,
              aggregateChars: this.aggregateTranscript().length,
            });
            this.resolveFlushWaiters();
            break;
          }
          if (this.tryFallbackWithoutPrompt(event)) {
            break;
          }
          const message = this.redactUpstreamErrors
            ? this.errorFallbackMessage
            : upstreamMessage;
          if (!this.sessionReady && this.startReject) {
            this.startReject(new Error(message));
          } else {
            this.callback({ type: 'error', message, at: Date.now() });
          }
        }
        this.resolveFlushWaiters();
        break;
      case 'session.finished':
        this.resolveFlushWaiters();
        break;
    }
  }

  private handleDelta(event: Record<string, unknown>): void {
    if (typeof event.item_id !== 'string' || typeof event.delta !== 'string') return;
    this.registerItem(event.item_id);
    const next = `${this.partialsByItem.get(event.item_id) ?? ''}${event.delta}`;
    this.partialsByItem.set(event.item_id, next);
    this.segmentCallback?.({ id: event.item_id, order: this.itemOrder.indexOf(event.item_id), text: next, final: false });
    this.trimUnconfirmedAudioOlderThan(Date.now() - PARTIAL_CONFIRMATION_LATENCY_MS);
    this.callback({ type: 'partial', text: this.aggregateTranscript(), at: Date.now() });
  }

  private handleText(event: Record<string, unknown>): void {
    if (typeof event.item_id !== 'string' || typeof event.text !== 'string') return;
    this.registerItem(event.item_id);
    const preview = `${event.text}${typeof event.stash === 'string' ? event.stash : ''}`;
    this.partialsByItem.set(event.item_id, preview);
    this.segmentCallback?.({ id: event.item_id, order: this.itemOrder.indexOf(event.item_id), text: preview, final: false });
    this.trimUnconfirmedAudioOlderThan(Date.now() - PARTIAL_CONFIRMATION_LATENCY_MS);
    this.callback({ type: 'partial', text: this.aggregateTranscript(), at: Date.now() });
  }

  private isNonFatalServerVadFinishError(message: string): boolean {
    if (this.protocolProfile !== 'qwen-asr-server-vad') return false;
    if (!this.serverVadFinishRequested) return false;
    if (!this.aggregateTranscript()) return false;
    return /input_audio_buffer|commit/i.test(message);
  }

  private handleCompleted(event: Record<string, unknown>): void {
    const itemTranscript = typeof event.transcript === 'string'
      ? event.transcript
      : typeof event.text === 'string'
        ? event.text
        : undefined;
    if (typeof event.item_id !== 'string' || typeof itemTranscript !== 'string') return;
    const partial = this.partialsByItem.get(event.item_id) ?? '';
    const aggregateBefore = this.aggregateTranscript();
    this.registerItem(event.item_id);
    this.finalsByItem.set(event.item_id, itemTranscript);
    this.segmentCallback?.({
      id: event.item_id, order: this.itemOrder.indexOf(event.item_id), text: itemTranscript, final: true,
      ...this.itemEndpoints.get(event.item_id),
    });
    this.itemEndpoints.delete(event.item_id);
    this.partialsByItem.delete(event.item_id);
    if (this.pendingCommitCount > 0) this.pendingCommitCount -= 1;
    this.trimUnconfirmedAudioOlderThan(Date.now() - PARTIAL_CONFIRMATION_LATENCY_MS);
    const aggregateTranscript = this.aggregateTranscript();
    log.debug('transcription completed', {
      item_id: event.item_id,
      transcriptChars: itemTranscript.length,
      partialChars: partial.length,
      changedFromPartial: partial !== itemTranscript,
      aggregateChars: aggregateTranscript.length,
      changedAggregate: aggregateBefore !== aggregateTranscript,
      pendingCommitCount: this.pendingCommitCount,
    });
    if (aggregateTranscript) this.callback({ type: 'stable', text: aggregateTranscript, at: Date.now() });
    if (this.pendingCommitCount === 0) this.resolveFlushWaiters();
  }

  private registerItem(itemId: string): void {
    if (this.itemOrder.includes(itemId)) return;
    this.itemOrder.push(itemId);
    this.segmentCallback?.({ id: itemId, order: this.itemOrder.length - 1, text: '', final: false });
  }

  private aggregateTranscript(): string {
    return this.itemOrder
      .map((itemId) => this.finalsByItem.get(itemId) ?? this.partialsByItem.get(itemId) ?? '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private resetTranscriptState(): void {
    this.connected = false;
    this.sessionReady = false;
    this.lastSessionUpdateIncludedPrompt = false;
    this.promptFallbackAttemptedForConnection = false;
    if (!this.inRecovery) this.promptFallbackActive = false;
    this.bufferedMs = 0;
    this.pendingCommitCount = 0;
    this.flushResolvers = [];
    this.startResolve = undefined;
    this.startReject = undefined;
    this.intentionalClose = false;
    this.queuedAppendCount = 0;
    this.queuedAppendMs = 0;
    this.lastQueueLogAt = 0;
    this.sentChunkCount = 0;
    this.sentAudioMs = 0;
    this.itemEndpoints.clear();
    this.audioClockAligned = !this.inRecovery;
    this.inboundMsgCount = 0;
    this.lastInboundType = undefined;
    this.lastInboundAt = 0;
    this.lastSendAt = 0;
    this.serverVadFinishRequested = false;
    this.inboundTypesSeenThisSession = new Set();
    this.stopKeepAlive();
    this.stopHealthLog();
    if (!this.inRecovery) {
      this.itemOrder = [];
      this.partialsByItem = new Map();
      this.finalsByItem = new Map();
      this.clearUnconfirmedAudio();
    }
  }

  async recover(): Promise<void> {
    if (this.stopRequested) return;
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = this.performRecover().finally(() => {
      this.recoveryPromise = undefined;
    });
    return this.recoveryPromise;
  }

  async rotateSession(): Promise<void> {
    if (this.stopRequested) return;
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = this.performRotateSession().finally(() => {
      this.recoveryPromise = undefined;
    });
    return this.recoveryPromise;
  }

  private async performRotateSession(): Promise<void> {
    if (this.inRecovery) return;
    if (!this.connectionProvider) {
      await this.performRecover();
      return;
    }
    const startedAt = Date.now();
    let standbySocket: WebSocket;
    let standbyUrl: string;
    try {
      const standby = await this.openStandbySocket();
      standbySocket = standby.socket;
      standbyUrl = standby.url;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error ?? '');
      if (isVoiceInputStartRateLimited(error) || /\b429\b|too many|rate.?limit|concurrency|concurrent/i.test(errorMessage)) {
        log.info('rotateSession: standby hit concurrency rate limit, falling back to break-before-make');
        await this.closeCurrentSocketAndWait(500);
        await this.performRecover().catch((recoverError: unknown) => {
          this.callback({ type: 'disconnected', at: Date.now() });
          throw recoverError;
        });
        return;
      }
      throw error;
    }

    if (this.stopRequested) {
      if (standbySocket.readyState === WebSocket.OPEN) standbySocket.close();
      else if (standbySocket.readyState === WebSocket.CONNECTING) standbySocket.terminate();
      return;
    }

    const oldSocket = this.socket;
    for (const [itemId, partialText] of this.partialsByItem) {
      if (partialText && !this.finalsByItem.has(itemId)) {
        this.finalsByItem.set(itemId, partialText);
      }
    }
    this.partialsByItem.clear();

    const replay = [...this.unconfirmedAudio];
    const replayMs = replay.reduce((sum, item) => sum + item.durationMs, 0);

    this.activeRealtimeUrl = standbyUrl;
    this.socket = standbySocket;
    this.connected = true;
    this.sessionReady = true;
    this.bufferedMs = 0;
    this.pendingCommitCount = 0;
    this.intentionalClose = false;
    this.audioClockAligned = false;
    this.serverVadFinishRequested = false;
    this.attachSocketHandlers(standbySocket);
    this.startKeepAlive();
    this.startHealthLog();

    for (const chunk of replay) {
      if (standbySocket.readyState !== WebSocket.OPEN) break;
      this.sendWs(buildAppendAudioMessage(chunk.pcm.toString('base64'), this.protocolProfile));
      this.bufferedMs += chunk.durationMs;
      this.sentChunkCount += 1;
      this.sentAudioMs += chunk.durationMs;
    }

    if (oldSocket && oldSocket !== standbySocket) {
      if (oldSocket.readyState === WebSocket.OPEN) oldSocket.close();
      else if (oldSocket.readyState === WebSocket.CONNECTING) oldSocket.terminate();
    }

    log.info('rotateSession: realtime ASR make-before-break cutover complete', {
      preservedItems: this.itemOrder.length,
      replayChunks: replay.length,
      replayMs: Math.round(replayMs),
      elapsedMs: Date.now() - startedAt,
    });
  }

  private async openStandbySocket(): Promise<{ socket: WebSocket; url: string }> {
    const hintedOrigin = this.proxyHintUrl ? realtimeUrlOrigin(this.proxyHintUrl) : null;
    const hintedAgentPromise = this.connectionProvider && this.proxyHintUrl
      ? createOutboundHttpAgent(this.proxyHintUrl).catch(() => undefined)
      : null;
    const dynamicConnection = await this.connectionProvider!();
    if (this.stopRequested) throw new Error('Realtime ASR standby connection stopped.');
    const canReuseHint = hintedAgentPromise !== null
      && hintedOrigin !== null
      && realtimeUrlOrigin(dynamicConnection.websocketUrl) === hintedOrigin;
    const wsAgent = canReuseHint
      ? await hintedAgentPromise
      : await createOutboundHttpAgent(dynamicConnection.websocketUrl);
    if (this.stopRequested) throw new Error('Realtime ASR standby connection stopped.');
    const socket = new WebSocket(dynamicConnection.websocketUrl, {
      headers: realtimeHeaders(dynamicConnection.authorizationToken, {
        ...this.extraHeaders,
        ...dynamicConnection.headers,
      }),
      agent: wsAgent,
    });
    if (dynamicConnection.onUpgradeResponse) {
      socket.once('upgrade', (response) => {
        dynamicConnection.onUpgradeResponse?.(response.headers);
      });
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(connectTimer);
        socket.off('open', onOpen);
        socket.off('message', onMessage);
        socket.off('error', onError);
        socket.off('close', onClose);
        socket.off('unexpected-response', onUnexpectedResponse);
      };
      const fail = (error: Error, terminateSocket: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (terminateSocket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
          if (socket.readyState === WebSocket.CONNECTING) socket.on('error', () => undefined);
          socket.terminate();
        }
        reject(error);
      };
      const connectTimer = setTimeout(() => {
        fail(new Error(`Realtime ASR standby connection timed out after ${this.connectTimeoutMs}ms`), true);
      }, this.connectTimeoutMs);
      const onOpen = (): void => {
        if (settled) return;
        if (this.stopRequested) {
          fail(new Error('Realtime ASR standby connection opened after stop.'), true);
          return;
        }
        socket.send(JSON.stringify(buildSessionUpdateMessage(
          this.model,
          this.sourceLanguage,
          this.pcmSampleRate,
          this.protocolProfile,
        )));
      };
      const onMessage = (raw: WebSocket.RawData): void => {
        if (settled) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!isRecord(parsed) || typeof parsed.type !== 'string') return;
        if (parsed.type === 'session.updated') {
          settled = true;
          cleanup();
          resolve();
        } else if (parsed.type === 'error') {
          const message = realtimeErrorMessage(parsed, this.errorFallbackMessage, this.redactUpstreamErrors);
          fail(new Error(message), true);
        }
      };
      const onError = (error: Error): void => fail(error, false);
      const onClose = (): void => fail(new Error('Realtime ASR standby connection closed before ready.'), false);
      const onUnexpectedResponse = (_request: ClientRequest, response: IncomingMessage): void => {
        response.resume();
        const statusCode = response.statusCode ?? 'unknown';
        fail(new Error(`Realtime ASR standby handshake failed: HTTP ${statusCode}`), true);
      };
      socket.once('open', onOpen);
      socket.on('message', onMessage);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.once('unexpected-response', onUnexpectedResponse);
    });
    return { socket, url: dynamicConnection.websocketUrl };
  }

  private async closeCurrentSocketAndWait(timeoutMs: number): Promise<void> {
    const oldSocket = this.socket;
    this.socket = undefined;
    this.connected = false;
    this.sessionReady = false;
    this.stopKeepAlive();
    if (!oldSocket || oldSocket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        oldSocket.off('close', done);
        resolve();
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      oldSocket.once('close', done);
      if (oldSocket.readyState === WebSocket.OPEN) oldSocket.close();
      else {
        oldSocket.on('error', () => undefined);
        oldSocket.terminate();
      }
    });
  }

  private async performRecover(): Promise<void> {
    if (this.inRecovery) return;
    this.inRecovery = true;
    const startedAt = Date.now();
    const replayMs = this.unconfirmedAudioMs;
    let frozenPartialItems = 0;
    for (const [itemId, partialText] of this.partialsByItem) {
      if (partialText && !this.finalsByItem.has(itemId)) {
        this.finalsByItem.set(itemId, partialText);
        frozenPartialItems += 1;
      }
    }
    this.partialsByItem.clear();
    log.info('recover: tearing down failed transport and replaying unconfirmed audio', {
      replayMs: Math.round(replayMs),
      replayChunks: this.unconfirmedAudio.length,
      frozenPartialItems,
      preservedItemCount: this.itemOrder.length,
    });
    try {
      await this.stopSocket({ forRecovery: true });
      if (this.stopRequested) return;
      const startPromise = this.start({ recovering: true });
      const startResult = await Promise.race<'ok' | 'timeout'>([
        startPromise.then(() => 'ok' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), RECOVER_TIMEOUT_MS)),
      ]);
      if (startResult === 'timeout') {
        this.teardownRecoveredSocketAfterStop();
        throw new Error(`recover: reconnect did not become ready within ${RECOVER_TIMEOUT_MS}ms`);
      }
      if (this.stopRequested) {
        this.teardownRecoveredSocketAfterStop();
        return;
      }
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN || !this.sessionReady) {
        throw new Error('recover: socket not ready after reconnect');
      }
      let replayedMs = 0;
      for (const { pcm, durationMs } of this.unconfirmedAudio) {
        socket.send(JSON.stringify(buildAppendAudioMessage(pcm.toString('base64'), this.protocolProfile)));
        if (this.recorder) {
          this.recorder.recordWs('outbound', { type: 'input_audio_buffer.append', audio_b64_len: Math.ceil(pcm.length * 4 / 3), replay: true });
        }
        this.bufferedMs += durationMs;
        replayedMs += durationMs;
      }
      log.info('recover: replay complete', {
        replayedMs: Math.round(replayedMs),
        elapsedMs: Date.now() - startedAt,
      });
    } finally {
      this.inRecovery = false;
    }
  }

  private startHealthLog(): void {
    this.stopHealthLog();
    let prevSent = this.sentChunkCount;
    let prevSentMs = this.sentAudioMs;
    let prevQueued = this.queuedAppendCount;
    let prevInbound = this.inboundMsgCount;
    this.healthLogTimer = setInterval(() => {
      const now = Date.now();
      const sent = this.sentChunkCount - prevSent;
      const sentMs = Math.round(this.sentAudioMs - prevSentMs);
      const queued = this.queuedAppendCount - prevQueued;
      const inbound = this.inboundMsgCount - prevInbound;
      prevSent = this.sentChunkCount;
      prevSentMs = this.sentAudioMs;
      prevQueued = this.queuedAppendCount;
      prevInbound = this.inboundMsgCount;
      log.debug('transport_health', {
        sentChunks: sent,
        sentMs,
        queuedChunks: queued,
        inboundMsgs: inbound,
        bufferedMs: Math.round(this.bufferedMs),
        unconfirmedAudioMs: Math.round(this.unconfirmedAudioMs),
        connected: this.connected,
        sessionReady: this.sessionReady,
        socketReadyState: this.socket?.readyState,
        msSinceLastSend: this.lastSendAt ? now - this.lastSendAt : null,
        msSinceLastInbound: this.lastInboundAt ? now - this.lastInboundAt : null,
        lastInboundType: this.lastInboundType,
      });
    }, TRANSPORT_HEALTH_LOG_INTERVAL_MS);
  }

  private stopHealthLog(): void {
    if (this.healthLogTimer === undefined) return;
    clearInterval(this.healthLogTimer);
    this.healthLogTimer = undefined;
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        socket.ping();
        this.armPongTimeout(socket);
      } catch (error) {
        log.debug('keepalive ping failed', {
          error: error instanceof Error ? error.message : String(error),
          socketReadyState: socket.readyState,
        });
      }
    }, KEEPALIVE_PING_INTERVAL_MS);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer !== undefined) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
    this.clearPongTimeout();
  }

  private armPongTimeout(socket: WebSocket): void {
    this.clearPongTimeout();
    this.pongTimeoutTimer = setTimeout(() => {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      log.warn('keepalive pong timeout, terminating socket', {
        timeoutMs: KEEPALIVE_PONG_TIMEOUT_MS,
      });
      socket.terminate();
    }, KEEPALIVE_PONG_TIMEOUT_MS);
  }

  private clearPongTimeout(): void {
    if (this.pongTimeoutTimer === undefined) return;
    clearTimeout(this.pongTimeoutTimer);
    this.pongTimeoutTimer = undefined;
  }

  private resolveFlushWaiters(): void {
    this.flushResolvers.splice(0).forEach((resolve) => resolve());
  }
}

export function resamplePcm16(input: Buffer, fromRate: number, toRate: number): Buffer {
  if (fromRate === toRate) return input;
  if (input.length < 2 || fromRate <= 0 || toRate <= 0) return Buffer.alloc(0);

  const inputSamples = Math.floor(input.length / 2);
  const outputSamples = Math.max(1, Math.round(inputSamples * (toRate / fromRate)));
  const output = Buffer.alloc(outputSamples * 2);
  for (let index = 0; index < outputSamples; index += 1) {
    const sourceIndex = index * (fromRate / toRate);
    const low = Math.floor(sourceIndex);
    const high = Math.min(low + 1, inputSamples - 1);
    const ratio = sourceIndex - low;
    const lowSample = input.readInt16LE(low * 2);
    const highSample = input.readInt16LE(high * 2);
    const sample = Math.round(lowSample + (highSample - lowSample) * ratio);
    output.writeInt16LE(clampPcm16(sample), index * 2);
  }
  return output;
}

function estimatePcmDurationMs(byteLength: number, sampleRate: number): number {
  return byteLength / (sampleRate * 2 / 1000);
}

function clampPcm16(value: number): number {
  if (value > 32767) return 32767;
  if (value < -32768) return -32768;
  return value;
}

export function realtimeErrorMessage(
  event: Record<string, unknown>,
  fallbackMessage: string,
  redactUpstreamErrors = false,
): string {
  if (redactUpstreamErrors) return fallbackMessage;
  const error = event.error;
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return fallbackMessage;
}

function sessionUpdateIncludesOpenAiPrompt(message: Record<string, unknown>): boolean {
  const session = isRecord(message.session) ? message.session : undefined;
  const audio = isRecord(session?.audio) ? session.audio : undefined;
  const input = isRecord(audio?.input) ? audio.input : undefined;
  const transcription = isRecord(input?.transcription) ? input.transcription : undefined;
  return typeof transcription?.prompt === 'string' && transcription.prompt.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
