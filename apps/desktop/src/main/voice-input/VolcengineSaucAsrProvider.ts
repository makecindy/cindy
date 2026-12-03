import WebSocket from 'ws';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { ClientRequest, IncomingMessage } from 'node:http';
import {
  StopSoundActivity,
  buildVolcengineSaucCorpusContext,
  type AsrEvent,
  type AsrProvider,
  type AsrRecognitionHints,
  type AsrSegment,
  type AudioTrace,
} from '@cindy/voice-input-core';
import { createLogger } from '../logger.js';
import { createOutboundHttpAgent } from '../maker-host/outbound-fetch.desktop.js';
import type { CindyVoiceAsrConnection } from './CindyVoiceSessionClient.js';
import { resamplePcm16 } from './RealtimeAsrWebSocketProvider.js';
import { volcengineSaucLanguageCode } from './language.js';
import { mergeRecoveredTranscript } from './transcriptMerge.js';
import { describeAsrHandshakeTraceId, describeAsrWebSocketTarget } from './voiceInputAsrConfig.js';
import { isVoiceInputStartRateLimited } from './voiceInputStartError.js';
import { createWebSocketHandshakeTiming } from './webSocketHandshakeTiming.js';

type VolcengineSaucAsrProviderOptions = {
  proxyApiKey?: string;
  baseUrl?: string;
  endpointPath?: string;
  connectionProvider?: () => Promise<CindyVoiceAsrConnection>;
  /** Optional WS origin hint so system proxy resolution can overlap connectionProvider(). */
  proxyHintUrl?: string;
  resourceId: string;
  sourceLanguage?: string;
  recognitionHints?: AsrRecognitionHints;
  pcmSampleRate?: number;
  connectTimeoutMs?: number;
  missingCredentialMessage?: string;
  errorFallbackMessage?: string;
  /**
   * Called with proxyApiKey when the WebSocket handshake is rejected with HTTP 401 on the
   * gateway proxy path. The connectionProvider path (Cindy voice tokens) never calls it.
   */
  onAuthorizationRejected?: (token: string) => void;
};

const log = createLogger('voice-input:volcengine-sauc-asr');
const DEFAULT_PCM_SAMPLE_RATE = 16_000;
const CONNECT_TIMEOUT_MS = 5_000;
const FLUSH_TIMEOUT_MS = 4_000;
const RECOVER_TIMEOUT_MS = 5_000;
const KEEPALIVE_PING_INTERVAL_MS = 25_000;
const KEEPALIVE_PONG_TIMEOUT_MS = 8_000;
const MODEL_NAME = 'bigmodel';
const NONSTREAM_END_WINDOW_MS = 300;
const MAX_REPLAY_AUDIO_MS = 60_000;
const CONFIRMED_AUDIO_RETENTION_MS = 1_500;

const PROTOCOL_VERSION = 0x1;
const HEADER_SIZE_WORDS = 0x1;
const SERIALIZATION_NONE = 0x0;
const SERIALIZATION_JSON = 0x1;
const COMPRESSION_NONE = 0x0;
const COMPRESSION_GZIP = 0x1;

const MESSAGE_TYPE_FULL_CLIENT_REQUEST = 0x1;
const MESSAGE_TYPE_AUDIO_ONLY_REQUEST = 0x2;
const MESSAGE_TYPE_FULL_SERVER_RESPONSE = 0x9;
const MESSAGE_TYPE_SERVER_ACK = 0xb;
const MESSAGE_TYPE_SERVER_ERROR = 0xf;

const FLAG_NO_SEQUENCE = 0x0;
const FLAG_POSITIVE_SEQUENCE = 0x1;
const FLAG_NEGATIVE_SEQUENCE = 0x3;

type ParsedVolcengineMessage = {
  messageType: number;
  flags: number;
  sequence?: number;
  payload?: unknown;
  payloadText?: string;
};

type ReplayAudioChunk = {
  pcm: Buffer;
  durationMs: number;
  addedAt: number;
  sent: boolean;
};

/**
 * Volcengine SAUC streaming ASR provider routed through XD LiteLLM.
 *
 * This is intentionally separate from RealtimeAsrWebSocketProvider: the
 * endpoint is provider-native (`/volcengine/api/v3/sauc/bigmodel_async`), has
 * no model id, and uses Volcengine's compressed binary websocket protocol
 * instead of OpenAI-compatible realtime JSON events.
 */
export class VolcengineSaucAsrProvider implements AsrProvider {
  private readonly proxyApiKey?: string;
  private readonly baseUrl?: string;
  private readonly endpointPath?: string;
  private readonly connectionProvider?: () => Promise<CindyVoiceAsrConnection>;
  private readonly proxyHintUrl?: string;
  private readonly resourceId: string;
  private readonly sourceLanguage: string;
  private readonly recognitionHints?: AsrRecognitionHints;
  private readonly pcmSampleRate: number;
  private readonly connectTimeoutMs: number;
  private readonly missingCredentialMessage: string;
  private readonly errorFallbackMessage: string;
  private readonly onAuthorizationRejected?: (token: string) => void;
  private socket?: WebSocket;
  private callback: (event: AsrEvent) => void = () => {};
  private connected = false;
  private started = false;
  private sequence = 1;
  private sentAudioMs = 0;
  private lastTranscript = '';
  private sessionTranscriptPrefix = '';
  private unconfirmedAudio: ReplayAudioChunk[] = [];
  private unconfirmedAudioMs = 0;
  private flushResolvers: Array<() => void> = [];
  private finalRequested = false;
  private stableEmitted = false;
  private confirmedEndMs = 0;
  private readonly soundActivity: StopSoundActivity;
  private get lastSoundEndMs(): number { return this.soundActivity.lastSoundEndMs; }
  private recovered = false;
  private keepAliveTimer?: ReturnType<typeof setInterval>;
  private pongTimeoutTimer?: ReturnType<typeof setTimeout>;
  private recoveryPromise?: Promise<void>;
  private stopRequested = false;
  private startResolve?: () => void;
  private startReject?: (error: Error) => void;

  constructor(options: VolcengineSaucAsrProviderOptions) {
    this.proxyApiKey = options.proxyApiKey;
    this.baseUrl = options.baseUrl;
    this.endpointPath = options.endpointPath;
    this.connectionProvider = options.connectionProvider;
    this.proxyHintUrl = options.proxyHintUrl;
    this.resourceId = options.resourceId;
    this.sourceLanguage = options.sourceLanguage ?? 'auto';
    this.recognitionHints = options.recognitionHints;
    this.pcmSampleRate = options.pcmSampleRate ?? DEFAULT_PCM_SAMPLE_RATE;
    this.soundActivity = new StopSoundActivity(this.pcmSampleRate);
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.missingCredentialMessage = options.missingCredentialMessage ?? 'API key is required for Volcengine SAUC ASR.';
    this.errorFallbackMessage = options.errorFallbackMessage ?? 'Volcengine SAUC transcription failed.';
    this.onAuthorizationRejected = options.onAuthorizationRejected;
  }

  readonly endpointing = 'segment-final' as const;

  private segmentCallback?: (segment: AsrSegment) => void;
  private conversationSegments = new Map<string, AsrSegment>();
  private conversationSequence = 0;

  onSegment(callback: (segment: AsrSegment) => void): void {
    this.segmentCallback = callback;
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.callback = callback;
  }

  async start(): Promise<void> {
    if (!this.connectionProvider && !this.proxyApiKey) throw new Error(this.missingCredentialMessage);
    if (!this.connectionProvider && !this.baseUrl) throw new Error('Missing XD Gateway base URL');
    this.resetState();
    await this.openSocket();
  }

  private async resolveConnectionAndAgent(): Promise<{
    connection: CindyVoiceAsrConnection;
    agent: Awaited<ReturnType<typeof createOutboundHttpAgent>>;
    connectionResolvedAt: number;
    dialStartedAt: number;
  }> {
    const hintedOrigin = this.proxyHintUrl ? urlOrigin(this.proxyHintUrl) : null;
    const hintedAgentPromise = this.connectionProvider && this.proxyHintUrl
      ? createOutboundHttpAgent(this.proxyHintUrl).catch(() => undefined)
      : null;
    const connection: CindyVoiceAsrConnection = this.connectionProvider
      ? await this.connectionProvider()
      : {
          websocketUrl: toWebSocketUrl(this.baseUrl!, this.endpointPath!),
          authorizationToken: this.proxyApiKey!,
        };
    if (this.stopRequested) throw new Error('Volcengine SAUC ASR connection stopped.');
    const connectionResolvedAt = performance.now();
    // `ws` 不吃系统代理;直连时为 undefined,行为与不传一致。与 session 分配并行
    // 解析同源代理,避免再多等一跳系统 PAC / 代理查询。
    const canReuseHint = hintedAgentPromise !== null
      && hintedOrigin !== null
      && urlOrigin(connection.websocketUrl) === hintedOrigin;
    const agent = canReuseHint
      ? await hintedAgentPromise
      : await createOutboundHttpAgent(connection.websocketUrl);
    // 解析代理是一次异步往返,期间可能已停录 —— 复查后再建连,不留孤儿 socket。
    if (this.stopRequested) throw new Error('Volcengine SAUC ASR connection stopped.');
    return {
      connection,
      agent,
      connectionResolvedAt,
      dialStartedAt: performance.now(),
    };
  }

  private async openSocket(): Promise<void> {
    const openStartedAt = performance.now();
    const { connection, agent, connectionResolvedAt, dialStartedAt } = await this.resolveConnectionAndAgent();
    const handshakeTiming = createWebSocketHandshakeTiming();
    let socketOpenedAt = 0;
    const socket = new WebSocket(connection.websocketUrl, {
      headers: {
        ...connection.headers,
        Authorization: `Bearer ${connection.authorizationToken}`,
        'X-Api-Resource-Id': this.resourceId,
        'X-Api-Connect-Id': buildConnectId(),
      },
      agent,
      finishRequest: handshakeTiming.finishRequest,
    });
    if (connection.onUpgradeResponse) {
      socket.once('upgrade', (response) => {
        connection.onUpgradeResponse?.(response.headers);
      });
    }
    this.socket = socket;
    this.attachSocketHandlers(socket);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(connectTimer);
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('close', onClose);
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
          this.started = false;
        }
        if (terminateSocket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
          socket.terminate();
        }
        reject(error);
      };
      // Do not let provider-native WebSocket startup hang forever. Renderer
      // waits for voice-input:start before it can stop normally; a bounded
      // connect failure keeps the UI from falling back to its generic
      // "did not finish starting" watchdog.
      const connectTimer = setTimeout(() => {
        log.warn('volcengine sauc connection timed out before ready', {
          timeoutMs: this.connectTimeoutMs,
        });
        const error = new Error(`Volcengine SAUC ASR connection timed out after ${this.connectTimeoutMs}ms`);
        fail(error, true);
      }, this.connectTimeoutMs);
      const onOpen = (): void => {
        if (settled) return;
        if (this.stopRequested) {
          fail(new Error('Volcengine SAUC ASR connection opened after stop.'), true);
          return;
        }
        socketOpenedAt = performance.now();
        log.debug('websocket transport opened', { viaProxy: Boolean(agent), ...handshakeTiming.snapshot() });
        this.startKeepAlive();
        this.sendInitialRequest(socket);
      };
      const onError = (error: Error): void => {
        fail(error, false);
      };
      const onClose = (): void => {
        fail(new Error('Volcengine SAUC ASR connection closed before it was ready.'), false);
      };
      const onUnexpectedResponse = (_request: ClientRequest, response: IncomingMessage): void => {
        response.resume();
        const statusCode = response.statusCode ?? 'unknown';
        if (statusCode === 401 && !this.connectionProvider && this.proxyApiKey) {
          this.onAuthorizationRejected?.(this.proxyApiKey);
        }
        const statusMessage = response.statusMessage ? ` ${response.statusMessage}` : '';
        // Include the dialed host/path + gateway trace id: a handshake 404
        // against a gateway missing the ASR passthrough route is otherwise
        // indistinguishable from an upstream failure (issue #220).
        const traceId = describeAsrHandshakeTraceId(response.headers);
        const target = describeAsrWebSocketTarget(connection.websocketUrl);
        fail(new Error(
          `Volcengine SAUC ASR handshake failed: HTTP ${statusCode}${statusMessage} (${target}${traceId ? `, ${traceId}` : ''})`,
        ), true);
      };
      this.startResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.connected = true;
        this.started = true;
        const readyAt = performance.now();
        const totalMs = Math.round(readyAt - openStartedAt);
        const timingSummary = {
          connectionMs: Math.round(connectionResolvedAt - openStartedAt),
          proxyResolveMs: Math.round(dialStartedAt - connectionResolvedAt),
          socketOpenMs: socketOpenedAt ? Math.round(socketOpenedAt - dialStartedAt) : undefined,
          firstResponseMs: socketOpenedAt ? Math.round(readyAt - socketOpenedAt) : undefined,
          totalMs,
          viaProxy: Boolean(agent),
        };
        if (totalMs >= 1_000) {
          log.info('volcengine sauc slow connect breakdown', timingSummary);
        } else {
          log.debug('connected', {
            ...timingSummary,
            transport: { viaProxy: Boolean(agent), ...handshakeTiming.snapshot() },
          });
        }
        this.callback({ type: 'connected', at: Date.now() });
        resolve();
      };
      this.startReject = (error) => {
        fail(error, true);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.once('unexpected-response', onUnexpectedResponse);
    });
  }

  /**
   * Opens a standby SAUC socket without disturbing the active socket, waits for
   * its initial FullClientRequest ACK, and returns it ready for atomic cutover.
   */
  private async openStandbySocket(): Promise<WebSocket> {
    const { connection, agent } = await this.resolveConnectionAndAgent();
    const socket = new WebSocket(connection.websocketUrl, {
      headers: {
        ...connection.headers,
        Authorization: `Bearer ${connection.authorizationToken}`,
        'X-Api-Resource-Id': this.resourceId,
        'X-Api-Connect-Id': buildConnectId(),
      },
      agent,
    });
    if (connection.onUpgradeResponse) {
      socket.once('upgrade', (response) => {
        connection.onUpgradeResponse?.(response.headers);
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
        fail(new Error(`Volcengine SAUC standby connection timed out after ${this.connectTimeoutMs}ms`), true);
      }, this.connectTimeoutMs);
      const onOpen = (): void => {
        if (settled) return;
        if (this.stopRequested) {
          fail(new Error('Volcengine SAUC standby connection opened after stop.'), true);
          return;
        }
        this.sendInitialRequest(socket);
      };
      const onMessage = (data: WebSocket.RawData): void => {
        if (settled) return;
        let parsed: ParsedVolcengineMessage;
        try {
          parsed = decodeVolcengineMessage(rawDataToBuffer(data));
        } catch {
          fail(new Error(this.errorFallbackMessage), true);
          return;
        }
        if (parsed.messageType === MESSAGE_TYPE_SERVER_ERROR) {
          const message = extractErrorMessage(parsed.payload) ?? parsed.payloadText ?? this.errorFallbackMessage;
          fail(new Error(message), true);
          return;
        }
        if (parsed.messageType !== MESSAGE_TYPE_FULL_SERVER_RESPONSE && parsed.messageType !== MESSAGE_TYPE_SERVER_ACK) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => fail(error, false);
      const onClose = (): void => fail(new Error('Volcengine SAUC standby connection closed before ready.'), false);
      const onUnexpectedResponse = (_request: ClientRequest, response: IncomingMessage): void => {
        response.resume();
        const statusCode = response.statusCode ?? 'unknown';
        const traceId = describeAsrHandshakeTraceId(response.headers);
        const target = describeAsrWebSocketTarget(connection.websocketUrl);
        fail(new Error(
          `Volcengine SAUC standby handshake failed: HTTP ${statusCode} (${target}${traceId ? `, ${traceId}` : ''})`,
        ), true);
      };
      socket.once('open', onOpen);
      socket.on('message', onMessage);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.once('unexpected-response', onUnexpectedResponse);
    });
    return socket;
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    if (!this.started) return;
    const inputRate = trace?.sampleRate ?? DEFAULT_PCM_SAMPLE_RATE;
    const pcm = resamplePcm16(Buffer.from(chunk), inputRate, this.pcmSampleRate);
    if (pcm.length === 0) return;
    // Use the actual wire PCM clock, matching utterance end_time (milliseconds).
    const durationMs = estimatePcmDurationMs(pcm.length, this.pcmSampleRate);
    this.sentAudioMs += durationMs;
    this.soundActivity.append(pcm);
    const entry = this.addUnconfirmedAudio(pcm, durationMs);
    const socket = this.socket;
    if (!this.connected || !socket || socket.readyState !== WebSocket.OPEN) return;
    // flushAudio sends a dedicated final silence packet. No need to hold a
    // real audio packet back until the next append (40 ms in live capture).
    this.sendAudioEntry(entry, socket);
  }

  async flushAudio(): Promise<void> {
    if (this.stopRequested || !this.started || this.finalRequested) return;
    if (this.recoveryPromise) {
      await Promise.race([
        this.recoveryPromise,
        new Promise<void>((resolve) => setTimeout(resolve, RECOVER_TIMEOUT_MS)),
      ]);
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (this.sentAudioMs <= 0) return;
    this.finalRequested = true;
    // SAUC's two-pass mode finalizes utterances through VAD. Send a short
    // silence packet as the protocol-level final audio packet so the last
    // spoken word has a chance to enter the definite result instead of being
    // cut off by an empty final marker.
    const finalChunk = silencePcm16(this.pcmSampleRate, NONSTREAM_END_WINDOW_MS);
    socket.send(encodeAudioOnlyRequest(finalChunk, -this.nextSequence()));
    const silenceMs = this.sentAudioMs - this.lastSoundEndMs;
    const missedReasons: string[] = [];
    if (this.recovered) missedReasons.push('recovered_audio_clock');
    if (!this.stableEmitted) missedReasons.push('transcript_not_fully_confirmed');
    if (this.lastSoundEndMs <= 0) missedReasons.push('no_sound_position');
    if (this.confirmedEndMs <= 0) missedReasons.push('no_confirmed_audio_position');
    if (this.confirmedEndMs < this.lastSoundEndMs) missedReasons.push('sound_after_confirmed_audio');
    if (this.confirmedEndMs > this.sentAudioMs) missedReasons.push('confirmed_position_beyond_sent_audio');
    if (silenceMs < 2_000) missedReasons.push('silence_under_2000ms');
    // Capture before awaiting the final response: that response can change the
    // confirmation state and must not obscure why the original decision waited.
    // Positions are milliseconds on the transmitted PCM clock, not wall time.
    const stopDecision = {
      lastSoundEndMs: this.lastSoundEndMs,
      confirmedEndMs: this.confirmedEndMs,
      sentAudioMs: this.sentAudioMs,
      silenceMs,
      unconfirmedSoundMs: Math.max(0, this.lastSoundEndMs - this.confirmedEndMs),
      soundDetection: 'rms_duration_v1',
      soundThresholds: StopSoundActivity.thresholds,
      requiredSilenceMs: 2_000,
      hasStable: this.stableEmitted,
      recovered: this.recovered,
      fastFinish: missedReasons.length === 0,
      missedReasons,
    };
    log.debug('stop finalization decision', stopDecision);
    if (stopDecision.fastFinish) {
      log.debug('flush settled', { waitMs: 0, timedOut: false,
        sentAudioMs: Math.round(this.sentAudioMs), hasStable: true,
        reason: 'confirmed_before_stop', stopDecision });
      return;
    }
    const flushStartedAt = performance.now();
    let flushTimedOut = false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        flushTimedOut = true;
        resolve();
      }, FLUSH_TIMEOUT_MS);
      this.flushResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    // Stop-to-submit latency is dominated by this wait for the server's last
    // response; log it so a slow final pass is distinguishable from the
    // controller's own stable wait.
    log.debug('flush settled', {
      waitMs: Math.round(performance.now() - flushStartedAt),
      timedOut: flushTimedOut,
      sentAudioMs: Math.round(this.sentAudioMs),
      hasStable: this.stableEmitted,
      stopDecision,
    });
    if (this.lastTranscript && !this.stableEmitted) {
      this.callback({ type: 'stable', text: this.lastTranscript, at: Date.now() });
      this.stableEmitted = true;
    }
  }

  async recover(): Promise<void> {
    if (this.stopRequested || !this.started) return;
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = this.performRecover().finally(() => {
      this.recoveryPromise = undefined;
    });
    return this.recoveryPromise;
  }

  async rotateSession(): Promise<void> {
    if (this.stopRequested || !this.started) return;
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = this.performRotateSession().finally(() => {
      this.recoveryPromise = undefined;
    });
    return this.recoveryPromise;
  }

  private async performRotateSession(): Promise<void> {
    const startedAt = Date.now();
    let standbySocket: WebSocket;
    try {
      standbySocket = await this.openStandbySocket();
    } catch (error) {
      // If the upstream concurrency ceiling (maxConcurrentSessions=2) rejected
      // make-before-break with 429, fall back to break-before-make recovery so
      // long dictations still rotate cleanly instead of hitting 180s close.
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

    if (this.stopRequested || !this.started) {
      if (standbySocket.readyState === WebSocket.OPEN) standbySocket.close();
      else if (standbySocket.readyState === WebSocket.CONNECTING) standbySocket.terminate();
      return;
    }

    const oldSocket = this.socket;
    const prefix = this.lastTranscript;
    const replay = [...this.unconfirmedAudio];
    const replayMs = replay.reduce((sum, item) => sum + item.durationMs, 0);

    this.recovered = true;
    this.confirmedEndMs = 0;
    this.sequence = 1;
    this.finalRequested = false;
    this.stableEmitted = false;
    this.sessionTranscriptPrefix = prefix;
    this.socket = standbySocket;
    this.connected = true;
    this.attachSocketHandlers(standbySocket);
    this.startKeepAlive();

    for (const entry of replay) {
      if (standbySocket.readyState !== WebSocket.OPEN) break;
      standbySocket.send(encodeAudioOnlyRequest(entry.pcm, this.nextSequence()));
      entry.sent = true;
    }

    if (oldSocket && oldSocket !== standbySocket) {
      if (oldSocket.readyState === WebSocket.OPEN) oldSocket.close();
      else if (oldSocket.readyState === WebSocket.CONNECTING) oldSocket.terminate();
    }

    log.info('rotateSession: Volcengine SAUC make-before-break cutover complete', {
      prefixChars: prefix.length,
      replayChunks: replay.length,
      replayMs: Math.round(replayMs),
      elapsedMs: Date.now() - startedAt,
    });
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.started = false;
    this.connected = false;
    this.startReject?.(new Error('Volcengine SAUC stopped before the protocol was ready.'));
    this.clearUnconfirmedAudio();
    this.sessionTranscriptPrefix = '';
    this.teardownSocketForReconnect();
    if (this.recoveryPromise) {
      await Promise.race([
        this.recoveryPromise.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, RECOVER_TIMEOUT_MS)),
      ]);
    }
    this.teardownSocketForReconnect();
    this.callback({ type: 'disconnected', at: Date.now() });
  }

  async dispose(): Promise<void> {
    if (!this.stopRequested) await this.stop();
  }

  private resetState(): void {
    this.stopRequested = false;
    this.stopKeepAlive();
    // The initial full client request is auto-assigned sequence 1 by
    // Volcengine SAUC, so the first audio-only request must start at 2.
    this.sequence = 1;
    this.sentAudioMs = 0;
    this.confirmedEndMs = 0;
    this.soundActivity.reset();
    this.recovered = false;
    this.lastTranscript = '';
    this.sessionTranscriptPrefix = '';
    this.conversationSegments.clear();
    this.conversationSequence = 0;
    this.clearUnconfirmedAudio();
    this.finalRequested = false;
    this.stableEmitted = false;
    this.startResolve = undefined;
    this.startReject = undefined;
    this.resolveFlushWaiters();
  }

  private async closeCurrentSocketAndWait(timeoutMs: number): Promise<void> {
    const oldSocket = this.socket;
    this.socket = undefined;
    this.connected = false;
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
    // A replay uses a different audio origin. Do not compare its timestamps
    // with the original capture clock, even when the transcript prefix is empty.
    this.recovered = true;
    this.confirmedEndMs = 0;
    const prefix = this.lastTranscript;
    const initialReplayMs = this.unconfirmedAudioMs;
    const startedAt = Date.now();

    log.info('recover: reconnecting Volcengine SAUC and replaying unconfirmed audio', {
      replayChunks: this.unconfirmedAudio.length,
      replayMs: Math.round(initialReplayMs),
      prefixChars: prefix.length,
    });

    this.teardownSocketForReconnect();
    // A recovered SAUC websocket is a new provider-native session, but its
    // transcript must visually continue the old one. Preserve the delivered
    // prefix and replay audio that has not yet been confirmed, plus a tiny
    // recently-confirmed tail so network recovery cannot drop words that were
    // sent just before the partial transcript arrived.
    this.sequence = 1;
    this.finalRequested = false;
    this.stableEmitted = false;
    this.sessionTranscriptPrefix = prefix;

    // openSocket() owns the provider startup boundary, including connect
    // timeout and handshake failure. Reusing that single boundary here keeps
    // recovery failure logs consistent with first-start failures.
    await this.openSocket();
    if (this.stopRequested) {
      this.teardownSocketForReconnect();
      return;
    }

    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Volcengine SAUC ASR recover reconnected without an open socket.');
    }
    const replay = [...this.unconfirmedAudio];
    const replayMs = replay.reduce((sum, item) => sum + item.durationMs, 0);
    for (const entry of replay) {
      socket.send(encodeAudioOnlyRequest(entry.pcm, this.nextSequence()));
      entry.sent = true;
    }

    log.info('recover: Volcengine SAUC replay complete', {
      replayChunks: replay.length,
      replayMs: Math.round(replayMs),
      elapsedMs: Date.now() - startedAt,
    });
  }

  private teardownSocketForReconnect(): void {
    this.connected = false;
    this.stopKeepAlive();
    this.resolveFlushWaiters();
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    } else if (socket && socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  }

  private attachSocketHandlers(socket: WebSocket): void {
    socket.on('message', (data) => {
      if (this.socket !== socket) return;
      this.handleMessage(rawDataToBuffer(data));
    });
    socket.on('pong', () => {
      if (this.socket !== socket) return;
      this.clearPongTimeout();
    });
    socket.on('close', (code, reason) => {
      if (this.socket !== socket) return;
      log.debug('volcengine sauc connection closed', {
        code,
        reason: reason.toString('utf8'),
      });
      this.connected = false;
      this.stopKeepAlive();
      this.resolveFlushWaiters();
      this.callback({ type: 'disconnected', at: Date.now() });
    });
    socket.on('error', (error) => {
      if (this.socket !== socket) return;
      log.warn('volcengine sauc connection error', { error: error.message });
      this.connected = false;
      this.stopKeepAlive();
      this.resolveFlushWaiters();
      this.callback({ type: 'error', message: error.message || this.errorFallbackMessage, at: Date.now() });
    });
  }

  private sendInitialRequest(targetSocket = this.socket): void {
    const socket = targetSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const language = volcengineSaucLanguageCode(this.sourceLanguage);
    const corpusContext = buildVolcengineSaucCorpusContext(this.recognitionHints);
    socket.send(encodeFullClientRequest({
      user: {
        uid: 'xdt-maker',
      },
      audio: {
        format: 'pcm',
        codec: 'raw',
        rate: this.pcmSampleRate,
        bits: 16,
        channel: 1,
      },
      request: {
        model_name: MODEL_NAME,
        result_type: 'full',
        show_utterances: true,
        enable_nonstream: true,
        end_window_size: NONSTREAM_END_WINDOW_MS,
        enable_punc: true,
        enable_itn: true,
        ...(language ? { language } : {}),
        ...(corpusContext ? { corpus: { context: corpusContext } } : {}),
      },
    }));
  }

  private handleMessage(data: Buffer): void {
    let message: ParsedVolcengineMessage;
    try {
      message = decodeVolcengineMessage(data);
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      log.warn('failed to decode volcengine sauc message', { error: messageText });
      this.callback({ type: 'error', message: this.errorFallbackMessage, at: Date.now() });
      this.startReject?.(new Error(this.errorFallbackMessage));
      this.resolveFlushWaiters();
      return;
    }
    if (message.messageType === MESSAGE_TYPE_SERVER_ERROR) {
      const errorMessage = extractErrorMessage(message.payload) ?? message.payloadText ?? this.errorFallbackMessage;
      this.callback({ type: 'error', message: errorMessage, at: Date.now() });
      this.startReject?.(new Error(errorMessage));
      this.resolveFlushWaiters();
      return;
    }
    if (message.messageType !== MESSAGE_TYPE_FULL_SERVER_RESPONSE && message.messageType !== MESSAGE_TYPE_SERVER_ACK) {
      return;
    }
    this.startResolve?.();

    this.publishConversationSnapshot(message.payload);
    const rawTranscript = extractTranscript(message.payload);
    const transcript = mergeRecoveredTranscript(this.sessionTranscriptPrefix, rawTranscript);
    const confirmation = getTranscriptConfirmation(message.payload, rawTranscript);
    const isDefinite = confirmation.confirmed;
    const isLastResponse = isProtocolLastResponse(message);
    if (rawTranscript) {
      this.clearConfirmedAudio(Date.now() - CONFIRMED_AUDIO_RETENTION_MS);
    }
    if (rawTranscript) this.confirmedEndMs = confirmation.endMs;
    if (transcript && (transcript !== this.lastTranscript || isDefinite !== this.stableEmitted)) {
      this.lastTranscript = transcript;
      this.stableEmitted = isDefinite;
      this.callback({
        type: isDefinite ? 'stable' : 'partial',
        text: transcript,
        at: Date.now(),
      });
    }
    if (this.finalRequested && isLastResponse) {
      this.resolveFlushWaiters();
    }
  }

  private publishConversationSnapshot(payload: unknown): void {
    if (!this.segmentCallback || !isRecord(payload)) return;
    const results = Array.isArray(payload.result) ? payload.result : [payload.result];
    // We request result_type=full. Only a well-formed utterance snapshot can
    // replace its provisional tail; ACKs/missing fields are not deletions.
    const authoritative = results.length > 0 && !results.some((result) => !isRecord(result)
      || !Array.isArray(result.utterances)
      || result.utterances.some((item) => !isRecord(item) || typeof item.text !== 'string'
        || typeof item.start_time !== 'number' || !Number.isFinite(item.start_time)));
    const segments = extractConversationSegments(payload);
    const keys = new Set(segments.map((segment) => segment.id));
    if (keys.size !== segments.length) return;
    let replacedPartials = 0;
    for (const [key, previous] of this.conversationSegments) {
      if (!authoritative || previous.final || keys.has(key)) continue;
      // Until definite=true, SAUC may revise timestamps or split/merge a
      // sentence. Retire the superseded draft instead of waiting for a final
      // that no longer exists. Empty final removes text through the existing
      // segment contract; it never promotes provisional words into a message.
      this.segmentCallback({ ...previous, text: '', final: true, audioEndMs: undefined });
      this.conversationSegments.delete(key);
      replacedPartials++;
    }
    for (const segment of segments) {
      const previous = this.conversationSegments.get(segment.id);
      if (previous?.final) continue;
      const projected = {
        ...segment,
        // A timestamp can reappear after a provisional revision. Never reuse
        // its retired ID, which the continuous consumer may already consume.
        id: previous?.id ?? `sauc:${++this.conversationSequence}`,
        audioEndMs: this.recovered ? undefined : segment.audioEndMs,
      };
      this.conversationSegments.set(segment.id, projected);
      this.segmentCallback(projected);
    }
    if (replacedPartials) log.debug('conversation snapshot reconciled', {
      replacedPartials,
      segments: segments.length,
      pendingFinalSegments: segments.filter((segment) => !segment.final).length,
    });
  }

  private nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  private sendAudioEntry(entry: ReplayAudioChunk, socket: WebSocket): void {
    socket.send(encodeAudioOnlyRequest(entry.pcm, this.nextSequence()));
    entry.sent = true;
  }

  private addUnconfirmedAudio(pcm: Buffer, durationMs: number): ReplayAudioChunk {
    const entry: ReplayAudioChunk = {
      pcm,
      durationMs,
      addedAt: Date.now(),
      sent: false,
    };
    this.unconfirmedAudio.push(entry);
    this.unconfirmedAudioMs += durationMs;
    this.pruneReplayAudio();
    return entry;
  }

  private clearConfirmedAudio(cutoffMs: number): void {
    if (this.unconfirmedAudio.length === 0) return;
    this.unconfirmedAudio = this.unconfirmedAudio.filter((entry) => !entry.sent || entry.addedAt >= cutoffMs);
    this.unconfirmedAudioMs = this.unconfirmedAudio.reduce((sum, entry) => sum + entry.durationMs, 0);
  }

  private clearUnconfirmedAudio(): void {
    this.unconfirmedAudio = [];
    this.unconfirmedAudioMs = 0;
  }

  private pruneReplayAudio(): void {
    while (this.unconfirmedAudioMs > MAX_REPLAY_AUDIO_MS && this.unconfirmedAudio.length > 1) {
      const removed = this.unconfirmedAudio.shift();
      if (!removed) break;
      this.unconfirmedAudioMs -= removed.durationMs;
    }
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
        log.debug('volcengine sauc keepalive ping failed', {
          error: error instanceof Error ? error.message : String(error),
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
      log.warn('volcengine sauc keepalive pong timeout, terminating socket');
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

export function encodeFullClientRequest(payload: Record<string, unknown>): Buffer {
  return encodeVolcengineRequest({
    messageType: MESSAGE_TYPE_FULL_CLIENT_REQUEST,
    flags: FLAG_NO_SEQUENCE,
    serialization: SERIALIZATION_JSON,
    compression: COMPRESSION_GZIP,
    payload: Buffer.from(JSON.stringify(payload), 'utf8'),
  });
}

export function encodeAudioOnlyRequest(pcm: Buffer, sequence: number): Buffer {
  const hasPayload = pcm.length > 0;
  return encodeVolcengineRequest({
    messageType: MESSAGE_TYPE_AUDIO_ONLY_REQUEST,
    flags: sequence < 0
      ? FLAG_NEGATIVE_SEQUENCE
      : FLAG_POSITIVE_SEQUENCE,
    sequence,
    serialization: SERIALIZATION_NONE,
    compression: hasPayload ? COMPRESSION_GZIP : COMPRESSION_NONE,
    payload: pcm,
  });
}

function encodeVolcengineRequest(input: {
  messageType: number;
  flags: number;
  sequence?: number;
  serialization: number;
  compression: number;
  payload: Buffer;
}): Buffer {
  const compressedPayload = input.compression === COMPRESSION_GZIP ? gzipSync(input.payload) : input.payload;
  const header = Buffer.from([
    (PROTOCOL_VERSION << 4) | HEADER_SIZE_WORDS,
    (input.messageType << 4) | input.flags,
    (input.serialization << 4) | input.compression,
    0x00,
  ]);
  const sequence = input.flags === FLAG_NO_SEQUENCE ? Buffer.alloc(0) : Buffer.alloc(4);
  if (sequence.length > 0) sequence.writeInt32BE(input.sequence ?? 0, 0);
  const payloadSize = Buffer.alloc(4);
  payloadSize.writeUInt32BE(compressedPayload.length, 0);
  return Buffer.concat([header, sequence, payloadSize, compressedPayload]);
}

export function decodeVolcengineMessage(data: Buffer): ParsedVolcengineMessage {
  if (data.length < 4) {
    return { messageType: 0, flags: 0 };
  }
  const headerSize = (data[0] & 0x0f) * 4;
  const messageType = data[1] >> 4;
  const flags = data[1] & 0x0f;
  const serialization = data[2] >> 4;
  const compression = data[2] & 0x0f;
  let offset = headerSize;
  let sequence: number | undefined;
  if (messageType === MESSAGE_TYPE_SERVER_ERROR) {
    if (data.length < offset + 8) return { messageType, flags };
    const code = data.readInt32BE(offset);
    offset += 4;
    const payloadSize = data.readUInt32BE(offset);
    offset += 4;
    if (payloadSize <= 0 || data.length < offset + payloadSize) {
      return { messageType, flags, payload: { code } };
    }
    let payloadBuffer = data.subarray(offset, offset + payloadSize);
    if (compression === COMPRESSION_GZIP) {
      payloadBuffer = gunzipSync(payloadBuffer);
    }
    const payloadText = payloadBuffer.toString('utf8');
    return { messageType, flags, payload: { code, message: payloadText }, payloadText };
  }
  if (flags === FLAG_POSITIVE_SEQUENCE || flags === FLAG_NEGATIVE_SEQUENCE) {
    if (data.length < offset + 4) return { messageType, flags };
    sequence = data.readInt32BE(offset);
    offset += 4;
  }
  if (data.length < offset + 4) return { messageType, flags, sequence };
  const payloadSize = data.readUInt32BE(offset);
  offset += 4;
  if (payloadSize <= 0 || data.length < offset + payloadSize) {
    return { messageType, flags, sequence };
  }
  let payloadBuffer = data.subarray(offset, offset + payloadSize);
  if (compression === COMPRESSION_GZIP) {
    payloadBuffer = gunzipSync(payloadBuffer);
  }
  const payloadText = payloadBuffer.toString('utf8');
  if (serialization === SERIALIZATION_JSON || looksLikeJson(payloadText)) {
    try {
      return { messageType, flags, sequence, payload: JSON.parse(payloadText), payloadText };
    } catch {
      return { messageType, flags, sequence, payloadText };
    }
  }
  return { messageType, flags, sequence, payloadText };
}

function rawDataToBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function extractTranscript(payload: unknown): string {
  let best = '';
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const name = key.toLowerCase();
      if (typeof child === 'string' && (
        name === 'text' || name === 'transcript' || name === 'sentence' || name === 'asr_text'
      )) {
        const text = child.trim();
        // Match the previous stable descending sort: the first longest field
        // wins ties. Avoid collecting and sorting every candidate on each partial.
        if (text.length > best.length) best = text;
      }
      visit(child);
    }
  };
  visit(payload);
  return best;
}

function extractErrorMessage(payload: unknown): string | undefined {
  const values = collectStringFields(payload, new Set(['message', 'error', 'reason']));
  return values.map((value) => value.trim()).find(Boolean);
}

export function getTranscriptConfirmation(payload: unknown, transcript: string): { confirmed: boolean; endMs: number } {
  const unknown = { confirmed: false, endMs: 0 };
  if (!transcript || !isRecord(payload)) return unknown;
  const results = Array.isArray(payload.result) ? payload.result : [payload.result];
  // Only accept a matching aggregate, not an arbitrary nested definite flag.
  const result = results.find((item) => isRecord(item) && item.text === transcript);
  if (!isRecord(result) || !Array.isArray(result.utterances) || !result.utterances.length) return unknown;
  const utterances = result.utterances;
  if (!utterances.every((item) => isRecord(item) && item.definite === true && typeof item.text === 'string')) return unknown;
  const compact = (value: string): string => value.replace(/\s/gu, '');
  if (compact(utterances.map((item) => item.text).join('')) !== compact(transcript)) return unknown;
  const last = utterances[utterances.length - 1];
  const endMs = typeof last.end_time === 'number' && Number.isFinite(last.end_time) && last.end_time > 0
    ? last.end_time : 0;
  return { confirmed: true, endMs };
}

function isProtocolLastResponse(message: ParsedVolcengineMessage): boolean {
  return message.messageType === MESSAGE_TYPE_FULL_SERVER_RESPONSE
    && message.flags === FLAG_NEGATIVE_SEQUENCE;
}

function collectStringFields(value: unknown, keys: Set<string>): string[] {
  if (typeof value === 'string') return [];
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((item) => collectStringFields(item, keys));
  const result: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (keys.has(key.toLowerCase()) && typeof child === 'string') {
      result.push(child);
    }
    result.push(...collectStringFields(child, keys));
  }
  return result;
}

function urlOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function toWebSocketUrl(baseUrl: string, endpointPath: string): string {
  const url = new URL(`${trimTrailingSlashes(baseUrl.trim())}/${trimLeadingSlashes(endpointPath.trim())}`);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  return url.toString();
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function trimLeadingSlashes(value: string): string {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 47) start += 1;
  return value.slice(start);
}

function buildConnectId(): string {
  return `xdt-maker-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function estimatePcmDurationMs(byteLength: number, sampleRate: number): number {
  return byteLength / (sampleRate * 2 / 1000);
}

function silencePcm16(sampleRate: number, durationMs: number): Buffer {
  const sampleCount = Math.max(0, Math.round(sampleRate * durationMs / 1000));
  return Buffer.alloc(sampleCount * 2);
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Snapshot coordinates only; provisional timestamps are not durable segment IDs. */
export function extractConversationSegments(payload: unknown): AsrSegment[] {
  if (!isRecord(payload)) return [];
  const results = Array.isArray(payload.result) ? payload.result : [payload.result];
  return results.flatMap((result) => {
    if (!isRecord(result) || !Array.isArray(result.utterances)) return [];
    return result.utterances.flatMap((utterance) => {
      if (!isRecord(utterance) || typeof utterance.text !== 'string'
        || typeof utterance.start_time !== 'number' || !Number.isFinite(utterance.start_time)) return [];
      const audioEndMs = typeof utterance.end_time === 'number'
        && Number.isFinite(utterance.end_time) && utterance.end_time >= Math.max(0, utterance.start_time)
        ? utterance.end_time : undefined;
      // `definite` locks this segment's text; it is not a semantic end-of-turn.
      return [{
        id: String(utterance.start_time), order: utterance.start_time,
        text: utterance.text, final: utterance.definite === true,
        ...(audioEndMs !== undefined ? { audioEndMs } : {}),
      }];
    });
  });
}
