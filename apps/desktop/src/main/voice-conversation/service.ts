import type { RealtimeVoiceGuide } from '../../shared/realtimeVoice.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { observeAssistantReply } from '../cindy-brain/assistantReplyHook.js';
import { buildVoiceOpeningGreeting } from '@cindy/maker-core';
import type { CompanionCallDialogue, VoiceChatSyncUpdate } from './dialogue.js';
import { RealtimeVoicePreview } from './realtimePreview.js';
import {
  RealtimeVoiceSession,
  appendReconnectAudioChunk,
  clearOpeningGreetingAudioCache,
  createReconnectAudioBuffer,
  type ReconnectAudioBuffer,
  type RealtimeDisconnectInfo,
} from './realtimeSession.js';
import type { RealtimeConnection } from './realtimeModels.js';
import type {
  RealtimeProtocol,
  RealtimeVoiceSelection,
  RealtimePlaybackPosition,
} from '../../shared/realtimeVoice.js';
import {
  VoiceConversationInput,
  type AsrProvider,
  type AudioGate,
  type AudioTrace,
} from '@cindy/voice-input-core';
import {
  DEFAULT_VOICE_CALL_OPENING_GREETING,
  voiceModelKey,
  type SpeechModelSelection,
  type SpeechPreviewStart,
  type SpeechVoiceCatalog,
  type SpeechStartResult,
  type SpeechAudioResult,
  type VoiceExitDecision,
  type VoiceOpeningGreetingResult,
} from '../../shared/voiceConversation.js';
import type { VoiceInputSettings } from '../../shared/voiceInputData.js';
import type {
  VoiceConversationEvent,
  VoiceConversationModel,
  VoiceConversationStart,
} from '../../shared/voiceConversation.js';
import {
  acquireVoiceConversationLease,
  hasVoiceConversationLease,
  releaseVoiceConversationLease,
  setVoiceConversationSleeping,
} from './lease.js';
import { SpeechSynthesisSession, type SpeechConnection } from './speech.js';
import { SpeechSynthesisQueue } from './speechQueue.js';
import { loadSpeechVoices } from './voices.js';
import type { Logger } from '../logger.js';
import type { VoiceExitClassification } from './semanticExit.js';
import { SEMANTIC_VOICE_EXIT_MAX_CHARACTERS } from './semanticExitConfig.js';

const DEFAULT_REALTIME_DIAL_RETRY_DELAYS_MS = [1_000] as const;
const QWEN_DIAL_RATE_LIMIT_MAX_RETRIES = 2;
const QWEN_DIAL_RATE_LIMIT_MIN_DELAY_MS = 500;
const QWEN_DIAL_RATE_LIMIT_MAX_DELAY_MS = 1_500;
const DEFAULT_REALTIME_RECONNECT_DELAYS_MS = [1_000, 2_500, 5_000] as const;
const DEFAULT_SUBTITLE_RECONNECT_DELAYS_MS = [2_000, 5_000, 15_000] as const;
const SUBTITLE_HEALTHY_RESET_MS = 30_000;

export type VoiceCallSender = number | string;

export type VoiceCallStartOptions = {
  skipLocalAudioGate?: boolean;
  locale?: string;
  allowProviderShare?: boolean;
  isWakeAuthorized?: () => boolean;
};

type Call = {
  id: string;
  kind: 'conversation' | 'playback';
  sender: VoiceCallSender;
  owner: string;
  input: VoiceConversationInput | null;
  inputGeneration: number;
  inputTeardown: Promise<unknown>;
  inputReady: Promise<void>;
  speech: SpeechSynthesisQueue | null;
  replyObservation?: ReturnType<typeof observeAssistantReply>;
  speechMuted?: boolean;
  realtime?: RealtimeVoiceSession;
  pendingRealtime?: RealtimeVoiceSession;
  guideRefreshUsed?: boolean;
  realtimeProtocol?: RealtimeProtocol;
  connectionIsGatewayNative?: true;
  realtimeMuted?: boolean;
  realtimeQuestion?: boolean;
  realtimeReconnecting?: boolean;
  realtimeStandby?: boolean;
  sleeping?: boolean;
  sleepRequested?: boolean;
  sleepTransition: Promise<unknown>;
  realtimeWakePromise?: Promise<void>;
  realtimeInitialDialing?: boolean;
  dictationGeneration?: number;
  suspendedForDictation?: boolean;
  cancelRealtimeReconnect?: () => void;
  realtimeConnectionIdentity?: string;
  pendingRealtimeResults?: Array<{ taskId: string; text: string }>;
  reconnectAudio?: ReconnectAudioBuffer;
  subtitleInput?: VoiceConversationInput | null;
  subtitleInputReady?: Promise<void>;
  subtitleReplay?: ReconnectAudioBuffer;
  subtitleInputGeneration?: number;
  subtitleInputTeardown?: Promise<unknown>;
  subtitleFailureReason?: string;
  subtitleRestartAttempts?: number;
  subtitleStartedAt?: number;
  subtitleRestartTimer?: ReturnType<typeof setTimeout>;
  skipLocalAudioGate?: boolean;
  locale?: string;
  openingGreetingTriggered?: boolean;
  userSpoke?: boolean;
  selection: VoiceConversationStart;
  exitUtterance: { id: string; text: string } | null;
  exitJudgment: AbortController | null;
  dialogue?: CompanionCallDialogue;
};
type Preview = {
  id: string;
  sender: VoiceCallSender;
  owner: string;
  speech: SpeechSynthesisSession | RealtimeVoicePreview;
  timer?: ReturnType<typeof setTimeout>;
};

export class VoiceConversationService {
  private call: Call | null = null;
  private preview: Preview | null = null;
  private lastRealtimeOwner: string | null = null;

  constructor(
    private readonly deps: {
      owner(): string;
      hasDictation(): boolean;
      readCompletedReply?(sessionId: string, messageId: string): Promise<string>;
      assertCompanion(botId: string, sessionId: string): Promise<void>;
      assertSession?(sessionId: string, allowProviderShare?: boolean): Promise<void>;
      models(): VoiceConversationModel[];
      createDialogue?(
        selection: VoiceConversationStart & { allowProviderShare?: boolean },
        emit: (record: import('@cindy/maker-core').VoiceCallRecord) => void,
        nativeResult?: (taskId: string, text: string) => void,
        nativeProgress?: (
          taskId: string,
          progress: import('@cindy/maker-core').VoiceCallTaskProgress,
        ) => boolean | void,
        locale?: string,
        nativeChatSync?: (update: VoiceChatSyncUpdate) => unknown,
      ): CompanionCallDialogue;
      realtimeConnection?(selection: RealtimeVoiceSelection): RealtimeConnection;
      realtimeGuide?(modelId: string, force: boolean): Promise<RealtimeVoiceGuide | undefined>;
      realtimeDialRetryDelaysMs?: readonly number[];
      realtimeReconnectDelaysMs?: readonly number[];
      subtitleReconnectDelaysMs?: readonly number[];
      createProvider(): Promise<AsrProvider>;
      createAudioGate?(onFiltered: () => void): AudioGate | undefined;
      connection(selection: SpeechModelSelection): SpeechConnection;
      prepareConnection?(selection: SpeechModelSelection): Promise<SpeechConnection>;
      fetch: typeof fetch;
      hasReplyHook?(): boolean;
      classifyExit?(input: VoiceExitClassification): Promise<VoiceExitDecision>;
      getSettings?(): Pick<VoiceInputSettings, 'defaultOpeningGreetingOverride'>;
      emit(sender: VoiceCallSender, event: VoiceConversationEvent): void;
      log?: Pick<Logger, 'debug' | 'info' | 'warn'>;
    },
  ) {}

  isBusy(): boolean {
    return Boolean(
      this.call || this.preview || this.deps.hasDictation() || hasVoiceConversationLease(),
    );
  }

  models(): VoiceConversationModel[] {
    return this.deps.models();
  }

  async voices(selection: SpeechModelSelection): Promise<SpeechVoiceCatalog> {
    const owner = this.deps.owner();
    const connection = this.deps.prepareConnection
      ? await this.deps.prepareConnection(selection) : this.deps.connection(selection);
    const identity = JSON.stringify(connection);
    return loadSpeechVoices(
      connection,
      selection.modelId,
      this.deps.fetch,
      () => {
        if (
          this.deps.owner() !== owner ||
          JSON.stringify(this.deps.connection(selection)) !== identity
        )
          throw new Error('connection_changed');
      },
      selection.providerId ?? 'xd',
    );
  }

  private previewTransport(selection: SpeechPreviewStart, assertCurrent: () => void) {
    if (selection.mode === 'realtime') {
      const resolve = this.deps.realtimeConnection;
      if (!resolve) throw new Error('model_unavailable');
      const binding = resolve(selection);
      const identity = JSON.stringify(binding);
      return new RealtimeVoicePreview(binding, selection.modelId, () => {
        assertCurrent();
        if (JSON.stringify(resolve(selection)) !== identity) throw new Error('connection_changed');
      }, selection.providerId === 'xd' && this.deps.realtimeGuide
        ? force => this.deps.realtimeGuide!(selection.modelId, force)
        : undefined);
    }
    if (!this.models().some((model) => voiceModelKey(model) === voiceModelKey(selection)))
      throw new Error('model_unavailable');
    let binding = this.deps.connection(selection);
    let identity = JSON.stringify(binding);
    return new SpeechSynthesisSession({
      diagnostic: (event) =>
        this.deps.log?.[event.stage === 'error' ? 'warn' : 'info']('speech transport', {
          previewId: selection.previewId,
          ...event,
        }),
      connection: () => binding,
      prepareConnection: this.deps.prepareConnection ? async () => {
        binding = await this.deps.prepareConnection!(selection);
        identity = JSON.stringify(binding);
      } : undefined,
      fetch: this.deps.fetch,
      assertCurrent: () => {
        assertCurrent();
        if (JSON.stringify(this.deps.connection(selection)) !== identity) throw new Error('preview_ended');
      },
    });
  }

  private async assertTarget(botId: string | undefined, sessionId: string, allowProviderShare?: boolean): Promise<void> {
    if (botId) {
      await this.deps.assertCompanion(botId, sessionId);
      return;
    }
    if (this.deps.assertSession) {
      await this.deps.assertSession(sessionId, allowProviderShare);
      return;
    }
    throw new Error('invalid_session');
  }

  async startPreview(
    sender: VoiceCallSender,
    selection: SpeechPreviewStart,
  ): Promise<SpeechAudioResult> {
    if (this.call || this.preview || this.deps.hasDictation()) throw new Error('busy');
    const owner = this.deps.owner();
    const preview: Preview = {
      id: selection.previewId,
      sender,
      owner,
      speech: this.previewTransport(selection, () => {
        if (this.preview !== preview || this.deps.owner() !== owner) throw new Error('preview_ended');
      }),
    };
    if (!acquireVoiceConversationLease(preview.id)) throw new Error('busy');
    this.preview = preview;
    preview.timer = setTimeout(() => this.stopPreview(sender, preview.id), 60_000);
    try {
      if (selection.botId || selection.sessionId) {
        if (!selection.sessionId) throw new Error('invalid_session');
        await this.assertTarget(selection.botId, selection.sessionId);
      }
      return await preview.speech.start({
        requestId: preview.id,
        modelId: selection.modelId,
        voice: selection.voice,
        speed: selection.speed,
        text: selection.text,
      });
    } catch (error) {
      if (this.preview === preview) this.stopPreview(sender, preview.id);
      throw error;
    }
  }

  async readPreview(sender: VoiceCallSender, id: string): Promise<{ pcm: ArrayBuffer; done: boolean }> {
    const preview = this.preview;
    if (!preview || preview.sender !== sender || preview.id !== id)
      throw new Error('preview_ended');
    try {
      if (preview.owner !== this.deps.owner()) throw new Error('preview_ended');
      return await preview.speech.read(id);
    } catch (error) {
      if (this.preview === preview) this.stopPreview(sender, id);
      throw error;
    }
  }

  stopPreview(sender: VoiceCallSender, id?: string): void {
    const preview = this.preview;
    if (!preview || preview.sender !== sender || (id && preview.id !== id)) return;
    this.preview = null;
    clearTimeout(preview.timer);
    preview.speech.cancel();
    releaseVoiceConversationLease(preview.id);
  }

  async start(
    sender: VoiceCallSender,
    selection: VoiceConversationStart,
    options?: VoiceCallStartOptions,
  ): Promise<{ callId: string; serverModel?: string }> {
    if (selection.mode === 'realtime') return this.openRealtime(sender, selection, options);
    return this.open(sender, selection, 'conversation', options);
  }

  private async openRealtime(
    sender: VoiceCallSender,
    selection: VoiceConversationStart & RealtimeVoiceSelection,
    options?: VoiceCallStartOptions,
  ): Promise<{ callId: string; serverModel?: string }> {
    if (this.call || this.preview || this.deps.hasDictation()) throw new Error('busy');
    if (!this.deps.realtimeConnection) throw new Error('model_unavailable');
    const initialConnection = this.deps.realtimeConnection(selection);
    const id = selection.callId, owner = this.deps.owner();
    if (this.lastRealtimeOwner !== null && this.lastRealtimeOwner !== owner) {
      clearOpeningGreetingAudioCache({ includeDisk: false });
    }
    this.lastRealtimeOwner = owner;
    if (!acquireVoiceConversationLease(id)) throw new Error('busy');
    const call: Call = {
      id,
      kind: 'conversation',
      sender,
      owner,
      selection,
      speech: null,
      input: null,
      inputGeneration: 0,
      inputReady: Promise.resolve(),
      inputTeardown: Promise.resolve(),
      exitUtterance: null,
      exitJudgment: null,
      realtimeProtocol: initialConnection.protocol,
      connectionIsGatewayNative: initialConnection.gatewayNative,
      realtimeMuted: false,
      realtimeQuestion: false,
      realtimeReconnecting: false,
      realtimeStandby: false,
      sleeping: false,
      sleepTransition: Promise.resolve(),
      realtimeInitialDialing: true,
      suspendedForDictation: false,
      realtimeConnectionIdentity: JSON.stringify(initialConnection),
      subtitleInput: null,
      subtitleInputGeneration: 0,
      subtitleInputTeardown: Promise.resolve(),
      subtitleRestartAttempts: 0,
      skipLocalAudioGate: options?.skipLocalAudioGate === true,
      locale: options?.locale,
    };
    this.call = call;
    const callStartedAt = Date.now();
    const assertCurrent = () => {
      if (this.call !== call || this.deps.owner() !== owner) throw new Error('call_ended');
    };
    try {
      const allowProviderShare = typeof sender === 'number' || options?.allowProviderShare === true;
      await this.assertTarget(selection.botId, selection.sessionId, allowProviderShare);
      assertCurrent();
      call.dialogue = this.deps.createDialogue?.(
        { ...selection, allowProviderShare },
        (record) => {
          if (this.call === call && this.deps.owner() === owner)
            this.deps.emit(sender, { callId: id, event: { type: 'call-record', record } });
        },
        (taskId, text) => {
          if (call.realtime && !call.realtimeReconnecting && !call.realtimeStandby) {
            if (call.realtime.deliverResult(taskId, text)) return;
          }
          if (this.call === call && this.deps.owner() === owner) {
            const pending = (call.pendingRealtimeResults ??= []);
            if (!pending.some((item) => item.taskId === taskId)) {
              pending.push({ taskId, text });
            }
            if (
              call.realtimeStandby &&
              !call.realtimeReconnecting &&
              !call.suspendedForDictation &&
              !call.sleeping
            ) {
              void this.wakeRealtimeFromStandby(call, selection, assertCurrent);
            }
          }
        },
        (taskId, progress) =>
          !call.realtimeReconnecting && !call.realtimeStandby && !call.suspendedForDictation
            ? (call.realtime?.deliverProgress(taskId, progress) ?? false)
            : false,
        options?.locale,
        (update) => {
          if (
            this.call === call &&
            this.deps.owner() === owner &&
            call.realtime &&
            !call.realtimeReconnecting &&
            !call.realtimeStandby &&
            !call.suspendedForDictation
          ) {
            return call.realtime.syncChatContext(update);
          }
          return false;
        },
      );
      if (!call.dialogue) throw new Error('call_context_unavailable');
      const dialogueStartedAt = Date.now();
      await call.dialogue.start();
      const dialogueStartMs = Date.now() - dialogueStartedAt;
      assertCurrent();
      const realtimeStartedAt = Date.now();
      const dialRetryDelays =
        this.deps.realtimeDialRetryDelaysMs ?? DEFAULT_REALTIME_DIAL_RETRY_DELAYS_MS;
      let connectedSession: RealtimeVoiceSession | undefined;
      let guideReconnectUsed = false;
      for (let attempt = 1; ; attempt += 1) {
        assertCurrent();
        if (!this.isRealtimeStillOwned(call, selection)) {
          throw new Error('connection_changed');
        }
        const session = this.createRealtimeSession(
          call,
          selection,
          call.dialogue.nativeContext(),
          assertCurrent,
          true,
        );
        call.pendingRealtime = session;
        try {
          await session.start();
          if (call.pendingRealtime === session) call.pendingRealtime = undefined;
          assertCurrent();
          if (session.isStopped()) {
            const stoppedInfo = session.getLastDisconnect();
            throw new Error(
              stoppedInfo?.reason === 'realtime_guide_outdated'
                ? 'realtime_guide_outdated'
                : stoppedInfo?.quotaExceeded
                  ? 'quota_exceeded'
                  : 'realtime_unavailable',
            );
          }
          if (!this.isRealtimeStillOwned(call, selection)) {
            session.stop();
            throw new Error('connection_changed');
          }
          connectedSession = session;
          break;
        } catch (error) {
          session.stop();
          if (call.pendingRealtime === session) call.pendingRealtime = undefined;
          if (
            !guideReconnectUsed &&
            error instanceof Error &&
            error.message === 'realtime_guide_reconnect' &&
            this.isRealtimeStillOwned(call, selection)
          ) {
            guideReconnectUsed = true;
            attempt -= 1;
            continue;
          }
          const failure = session.getLastDisconnect();
          const rateLimited = failure?.dialRateLimited === true;
          const retryAfterMs = failure?.retryAfterMs ?? 0;
          const maxDialAttempts =
            1 +
            (rateLimited && dialRetryDelays.length
              ? QWEN_DIAL_RATE_LIMIT_MAX_RETRIES
              : dialRetryDelays.length);
          const canRetry =
            attempt < maxDialAttempts &&
            Boolean(failure?.recoverable) &&
            (!rateLimited || retryAfterMs <= QWEN_DIAL_RATE_LIMIT_MAX_DELAY_MS) &&
            failure?.reason !== 'dial_timeout' &&
            failure?.httpStatus !== 408 &&
            this.isRealtimeStillOwned(call, selection);
          if (!canRetry) {
            if (this.call === call && this.deps.owner() === call.owner) {
              const errorText =
                failure?.reason === 'realtime_guide_outdated'
                  ? 'realtime_guide_outdated'
                  : failure?.quotaExceeded
                    ? 'quota'
                    : '';
              this.deps.emit(call.sender, {
                callId: call.id,
                inputGeneration: call.inputGeneration,
                event: { type: 'error', text: errorText },
              });
            }
            throw error;
          }
          const minDelayMs = Math.max(QWEN_DIAL_RATE_LIMIT_MIN_DELAY_MS, retryAfterMs);
          const delayMs = rateLimited
            ? minDelayMs + Math.floor(Math.random() * (QWEN_DIAL_RATE_LIMIT_MAX_DELAY_MS - minDelayMs + 1))
            : Math.max(dialRetryDelays[attempt - 1] ?? 0, retryAfterMs);
          this.deps.log?.warn('realtime initial dial failed, retrying', {
            callId: call.id,
            ...(rateLimited
              ? {
                  requestedModel: selection.modelId,
                  dialRateLimited: true,
                }
              : {}),
            attempt,
            maxAttempts: maxDialAttempts,
            delayMs,
            reason: failure?.reason,
            stage: failure?.stage,
            ...(failure?.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
            ...(failure?.closeCode !== undefined ? { closeCode: failure.closeCode } : {}),
            ...(failure?.closeReasonToken ? { closeReasonToken: failure.closeReasonToken } : {}),
            ...(failure?.recentServerEvents?.length
              ? { recentServerEvents: failure.recentServerEvents }
              : {}),
          });
          if (delayMs > 0) {
            await new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer);
                if (call.cancelRealtimeReconnect === done) call.cancelRealtimeReconnect = undefined;
                resolve();
              };
              const timer = setTimeout(done, delayMs);
              call.cancelRealtimeReconnect = done;
            });
          }
        }
      }
      call.realtime = connectedSession!;
      call.realtimeInitialDialing = false;
      if (call.realtimeMuted || call.suspendedForDictation) call.realtime.setMuted(true);
      call.dialogue?.requestChatSync?.();
      const realtimeStartMs = Date.now() - realtimeStartedAt;
      assertCurrent();
      if (options?.isWakeAuthorized && !options.isWakeAuthorized())
        throw createIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
      const serverModel = call.realtime.getServerModel();
      this.deps.log?.info('realtime call ready', {
        callId: id,
        protocol: initialConnection.protocol,
        requestedModel: selection.modelId,
        ...(serverModel ? { serverModel } : {}),
        voice: selection.voice,
        ...(call.realtime.getAppliedSpeed() !== undefined
          ? { speed: call.realtime.getAppliedSpeed() }
          : {}),
        dialogueStartMs,
        realtimeStartMs,
        totalMs: Date.now() - callStartedAt,
      });
      this.startRealtimeSubtitleSidecar(call);
      return { callId: id, ...(serverModel ? { serverModel } : {}) };
    } catch (error) {
      await this.end(sender, id);
      throw error;
    }
  }

  private createRealtimeSession(
    call: Call,
    selection: VoiceConversationStart & RealtimeVoiceSelection,
    reference: string | import('@cindy/maker-core').NativeVoiceCallReference,
    assertCurrent: () => void,
    initialDial = false,
  ): RealtimeVoiceSession {
    let session!: RealtimeVoiceSession;
    session = new RealtimeVoiceSession({
      callId: call.id,
      initialDial,
      selection,
      connection: () => this.deps.realtimeConnection!(selection),
      ...(selection.providerId === 'xd' && this.deps.realtimeGuide ? {
        loadGuide: (force: boolean) => {
          if (force && call.guideRefreshUsed) return Promise.reject(new Error('realtime_guide_outdated'));
          if (force) call.guideRefreshUsed = true;
          return this.deps.realtimeGuide!(selection.modelId, force);
        },
      } : {}),
      assertCurrent,
      reference,
      transcriptionPrompt: call.dialogue!.nativeTranscriptionPrompt?.() || undefined,
      transcriptionLanguage: call.dialogue!.nativeTranscriptionLanguage?.() || undefined,
      log: this.deps.log,
      beginTurn: (itemId, role) => call.dialogue!.beginNativeTurn(itemId, role),
      turn: (itemId, role, text, complete) => call.dialogue!.nativeTurn(itemId, role, text, complete),
      handoff: (inputId, supplement, request, delivery) =>
        typeof call.dialogue!.nativeHandoffWithReceipt === 'function'
          ? call.dialogue!.nativeHandoffWithReceipt(inputId, supplement, request, delivery)
          : call.dialogue!.nativeHandoff(inputId, supplement, request, delivery),
      ...(typeof call.dialogue!.getChatState === 'function'
        ? {
            getChatState: (limit?: number, sessionId?: string) =>
              call.dialogue!.getChatState(sessionId ? { sessionId, limit } : limit),
          }
        : {}),
      ...(typeof call.dialogue!.listTasks === 'function'
        ? { listTasks: (input) => call.dialogue!.listTasks(input) }
        : {}),
      ...(typeof call.dialogue!.openTask === 'function'
        ? { openTask: (sessionId: string) => call.dialogue!.openTask(sessionId) }
        : {}),
      ...(typeof call.dialogue!.stopCurrentTurn === 'function'
        ? { stopChat: () => call.dialogue!.stopCurrentTurn() }
        : {}),
      ...(typeof call.dialogue!.manageQueue === 'function'
        ? { manageQueue: (input) => call.dialogue!.manageQueue(input) }
        : {}),
      interrupted: (itemId, omitFromResume) => call.dialogue!.nativeInterrupt(itemId, omitFromResume),
      createAudioGate: call.skipLocalAudioGate
        ? undefined
        : () =>
            this.deps.createAudioGate?.(() => {
              if (this.call === call && this.deps.owner() === call.owner)
                this.deps.emit(call.sender, {
                  callId: call.id,
                  inputGeneration: call.inputGeneration,
                  event: { type: 'speaker-filtered' },
                });
            }),
      emit: (event) => {
        if (this.call !== call || this.deps.owner() !== call.owner || call.realtime !== session) return;
        this.deps.emit(call.sender, { callId: call.id, inputGeneration: call.inputGeneration, event });
        if (
          call.realtimeProtocol === 'qwen-audio-realtime' &&
          (event.type === 'realtime-idle-ended' || event.type === 'error')
        ) {
          void this.end(call.sender, call.id);
        }
      },
      onDisconnect: (info) => {
        if (
          !info.wasReady ||
          !info.recoverable ||
          this.call !== call ||
          this.deps.owner() !== call.owner ||
          call.realtime !== session
        ) {
          return false;
        }
        const delays = this.deps.realtimeReconnectDelaysMs ?? DEFAULT_REALTIME_RECONNECT_DELAYS_MS;
        if (!delays.length) return false;
        const undelivered = session.takePendingResults();
        if (undelivered.length) {
          const pending = (call.pendingRealtimeResults ??= []);
          for (const item of undelivered) {
            if (!pending.some((existing) => existing.taskId === item.taskId)) {
              pending.push(item);
            }
          }
        }
        if ((call.realtimeMuted || call.suspendedForDictation) && !call.pendingRealtimeResults?.length) {
          call.realtime = undefined;
          call.realtimeStandby = true;
          call.realtimeReconnecting = false;
          this.emitRealtimeModel(call, undefined);
          this.deps.log?.info('realtime muted standby entered', {
            callId: call.id,
            reason: info.reason,
            closeCode: info.closeCode,
            ...(info.closeReasonToken ? { closeReasonToken: info.closeReasonToken } : {}),
            ...(info.recentServerEvents?.length
              ? { recentServerEvents: info.recentServerEvents }
              : {}),
            uptimeMs: info.uptimeMs,
            suspendedForDictation: Boolean(call.suspendedForDictation),
          });
          return true;
        }
        const pendingAudio = session.takePendingUserAudio();
        void this.reconnectRealtime(call, selection, assertCurrent, info, pendingAudio ?? undefined);
        return true;
      },
    });
    return session;
  }

  private isRealtimeStillOwned(
    call: Call,
    selection: VoiceConversationStart & RealtimeVoiceSelection,
  ): boolean {
    if (this.call !== call || this.deps.owner() !== call.owner) return false;
    try {
      return (
        JSON.stringify(this.deps.realtimeConnection!(selection)) === call.realtimeConnectionIdentity
      );
    } catch {
      return false;
    }
  }

  private emitRealtimeModel(call: Call, serverModel: string | undefined): void {
    this.deps.emit(call.sender, {
      callId: call.id,
      inputGeneration: call.inputGeneration,
      event: { type: 'realtime-model', ...(serverModel ? { serverModel } : {}) },
    });
  }

  private wakeRealtimeFromStandby(
    call: Call,
    selection: VoiceConversationStart & RealtimeVoiceSelection,
    assertCurrent: () => void,
  ): Promise<void> {
    if (call.sleeping) return Promise.resolve();
    if (call.realtimeWakePromise) return call.realtimeWakePromise;
    if (!call.realtimeStandby) return Promise.resolve();
    call.realtimeStandby = false;
    let wake: Promise<void> | undefined;
    wake = (async () => {
      if (!this.isRealtimeStillOwned(call, selection)) {
        if (this.call === call && this.deps.owner() === call.owner) {
          this.deps.log?.warn('realtime standby resume aborted', {
            callId: call.id,
            reason: 'connection_changed',
          });
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event: { type: 'error', text: '' },
          });
        }
        return;
      }
      let next: RealtimeVoiceSession | undefined;
      try {
        const reference = call.dialogue!.nativeReconnectContext?.() ?? call.dialogue!.nativeContext();
        next = this.createRealtimeSession(call, selection, reference, assertCurrent);
        call.pendingRealtime = next;
        await next.start();
        if (call.pendingRealtime === next) call.pendingRealtime = undefined;
        if (call.sleeping) {
          next.stop();
          call.realtimeStandby = true;
          return;
        }
        if (next.isStopped()) {
          const stoppedInfo = next.getLastDisconnect();
          throw new Error(stoppedInfo?.quotaExceeded ? 'quota_exceeded' : 'realtime_unavailable');
        }
        if (!this.isRealtimeStillOwned(call, selection)) {
          next.stop();
          if (this.call === call && this.deps.owner() === call.owner) {
            this.deps.emit(call.sender, {
              callId: call.id,
              inputGeneration: call.inputGeneration,
              event: { type: 'error', text: '' },
            });
          }
          return;
        }
        call.realtime = next;
        if (call.realtimeMuted || call.suspendedForDictation) next.setMuted(true);
        if (call.realtimeQuestion) next.setQuestion(true);
        const serverModel = next.getServerModel();
        this.emitRealtimeModel(call, serverModel);
        this.deps.log?.info('realtime resumed from standby', {
          callId: call.id,
          muted: Boolean(call.realtimeMuted),
          ...(serverModel ? { serverModel } : {}),
        });
        const pendingResults = call.pendingRealtimeResults?.splice(0) ?? [];
        for (const item of pendingResults) {
          next.deliverResult(item.taskId, item.text);
        }
        call.dialogue?.requestChatSync?.();
      } catch {
        next?.stop();
        if (call.pendingRealtime === next) call.pendingRealtime = undefined;
        if (call.sleeping) {
          call.realtimeStandby = true;
          return;
        }
        const failure = next?.getLastDisconnect() ?? null;
        if (failure && !failure.recoverable) {
          if (this.call === call && this.deps.owner() === call.owner) {
            this.deps.log?.warn('realtime standby resume aborted', {
              callId: call.id,
              reason: failure.reason,
              stage: failure.stage,
              ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
              ...(failure.closeCode !== undefined ? { closeCode: failure.closeCode } : {}),
              ...(failure.closeReasonToken ? { closeReasonToken: failure.closeReasonToken } : {}),
              ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
              ...(failure.quotaExceeded ? { quotaExceeded: true } : {}),
            });
            this.deps.emit(call.sender, {
              callId: call.id,
              inputGeneration: call.inputGeneration,
              event: { type: 'error', text: failure.quotaExceeded ? 'quota' : '' },
            });
          }
          return;
        }
        if (this.isRealtimeStillOwned(call, selection)) {
          this.deps.log?.warn('realtime standby resume failed, falling back to reconnect', {
            callId: call.id,
          });
          await this.reconnectRealtime(call, selection, assertCurrent, {
            reason: 'standby_resume_failed',
            recoverable: true,
            wasReady: true,
            uptimeMs: 0,
            ...(failure?.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
          });
        } else if (this.call === call && this.deps.owner() === call.owner) {
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event: { type: 'error', text: '' },
          });
        }
      }
    })().finally(() => {
      if (call.realtimeWakePromise === wake) call.realtimeWakePromise = undefined;
    });
    call.realtimeWakePromise = wake;
    return wake;
  }

  private async reconnectRealtime(
    call: Call,
    selection: VoiceConversationStart & RealtimeVoiceSelection,
    assertCurrent: () => void,
    info: RealtimeDisconnectInfo,
    seededAudio?: ReconnectAudioBuffer,
  ): Promise<void> {
    if (call.realtimeReconnecting) return;
    const delays = this.deps.realtimeReconnectDelaysMs ?? DEFAULT_REALTIME_RECONNECT_DELAYS_MS;
    const maxAttempts = delays.length;
    const seededSubtitleInput = call.subtitleInput;
    const seededChunkCount = seededAudio?.chunks.length ?? 0;
    call.realtimeReconnecting = true;
    call.realtime = undefined;
    call.reconnectAudio =
      !call.realtimeMuted && !call.suspendedForDictation && !call.realtimeQuestion
        ? (seededAudio ?? createReconnectAudioBuffer())
        : undefined;
    this.deps.log?.warn('realtime reconnect started', {
      callId: call.id,
      reason: info.reason,
      closeCode: info.closeCode,
      ...(info.closeReasonToken ? { closeReasonToken: info.closeReasonToken } : {}),
      ...(info.recentServerEvents?.length
        ? { recentServerEvents: info.recentServerEvents }
        : {}),
      errorCode: info.errorCode,
      uptimeMs: info.uptimeMs,
      maxAttempts,
    });

    const isStillOwned = (): boolean => {
      if (this.call !== call || this.deps.owner() !== call.owner || call.sleeping) return false;
      try {
        return JSON.stringify(this.deps.realtimeConnection!(selection)) === call.realtimeConnectionIdentity;
      } catch {
        return false;
      }
    };

    let nextAttemptMinDelayMs = info.retryAfterMs ?? 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!isStillOwned()) {
        call.realtimeReconnecting = false;
        call.reconnectAudio = undefined;
        if (call.sleeping) {
          call.realtimeStandby = true;
          return;
        }
        if (this.call === call && this.deps.owner() === call.owner) {
          this.deps.log?.warn('realtime reconnect aborted', {
            callId: call.id,
            reason: 'connection_changed',
          });
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event: { type: 'error', text: '' },
          });
        }
        return;
      }
      this.deps.emit(call.sender, {
        callId: call.id,
        inputGeneration: call.inputGeneration,
        event: { type: 'realtime-reconnecting', attempt, maxAttempts },
      });
      const delayMs = Math.max(delays[attempt - 1] ?? 0, nextAttemptMinDelayMs);
      nextAttemptMinDelayMs = 0;
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            if (call.cancelRealtimeReconnect === done) call.cancelRealtimeReconnect = undefined;
            resolve();
          };
          const timer = setTimeout(done, delayMs);
          call.cancelRealtimeReconnect = done;
        });
      }
      if (!isStillOwned()) {
        call.realtimeReconnecting = false;
        call.reconnectAudio = undefined;
        if (call.sleeping) {
          call.realtimeStandby = true;
          return;
        }
        if (this.call === call && this.deps.owner() === call.owner) {
          this.deps.log?.warn('realtime reconnect aborted', {
            callId: call.id,
            reason: 'connection_changed',
          });
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event: { type: 'error', text: '' },
          });
        }
        return;
      }
      let next: RealtimeVoiceSession | undefined;
      try {
        const excludeTurnId =
          seededAudio?.inputId &&
          call.reconnectAudio === seededAudio &&
          seededAudio.hasSpeech &&
          !seededAudio.overflowed &&
          seededAudio.chunks.length > 0 &&
          !call.realtimeMuted &&
          !call.suspendedForDictation &&
          !call.realtimeQuestion
            ? seededAudio.inputId
            : undefined;
        const reference =
          call.dialogue!.nativeReconnectContext?.(
            excludeTurnId ? { excludeTurnId } : undefined,
          ) ?? call.dialogue!.nativeContext();
        next = this.createRealtimeSession(call, selection, reference, assertCurrent);
        call.pendingRealtime = next;
        await next.start();
        if (call.pendingRealtime === next) call.pendingRealtime = undefined;
        if (call.sleeping) {
          next.stop();
          call.realtimeReconnecting = false;
          call.realtimeStandby = true;
          return;
        }
        if (next.isStopped()) {
          const stoppedInfo = next.getLastDisconnect();
          throw new Error(stoppedInfo?.quotaExceeded ? 'quota_exceeded' : 'realtime_unavailable');
        }
        if (!isStillOwned()) {
          next.stop();
          call.realtimeReconnecting = false;
          call.reconnectAudio = undefined;
          if (this.call === call && this.deps.owner() === call.owner) {
            this.deps.emit(call.sender, {
              callId: call.id,
              inputGeneration: call.inputGeneration,
              event: { type: 'error', text: '' },
            });
          }
          return;
        }
        const bufferedAudio = call.reconnectAudio;
        call.reconnectAudio = undefined;
        call.realtime = next;
        call.realtimeReconnecting = false;
        call.realtimeStandby = false;
        if (call.realtimeMuted || call.suspendedForDictation) next.setMuted(true);
        if (call.realtimeQuestion) next.setQuestion(true);
        const serverModel = next.getServerModel();
        this.emitRealtimeModel(call, serverModel);
        this.deps.log?.info('realtime reconnected', {
          callId: call.id,
          attempt,
          maxAttempts,
          ...(serverModel ? { serverModel } : {}),
        });
        this.deps.emit(call.sender, {
          callId: call.id,
          inputGeneration: call.inputGeneration,
          event: { type: 'realtime-reconnected' },
        });
        call.subtitleRestartAttempts = 0;
        if (!call.subtitleInput && !call.realtimeMuted && !call.suspendedForDictation) {
          this.startRealtimeSubtitleSidecar(call);
        }
        if (
          bufferedAudio?.hasSpeech &&
          !call.realtimeMuted &&
          !call.suspendedForDictation &&
          !call.realtimeQuestion
        ) {
          if (bufferedAudio.overflowed || !bufferedAudio.chunks.length) {
            this.deps.log?.warn('realtime reconnect audio lost', {
              callId: call.id,
              reason: 'buffer_overflow',
            });
            this.deps.emit(call.sender, {
              callId: call.id,
              inputGeneration: call.inputGeneration,
              event: { type: 'realtime-reconnect-audio-lost' },
            });
          } else {
            const replayedBytes = this.call === call && call.realtime === next
              ? next.replayAudio(bufferedAudio)
              : 0;
            const replayFailed = replayedBytes !== bufferedAudio.bytes;
            if (!replayFailed) {
              const alreadyTranscribedSeed =
                bufferedAudio === seededAudio &&
                (call.subtitleInput === seededSubtitleInput ||
                  Boolean(
                    seededAudio.inputId &&
                      call.dialogue?.hasCompletedNativeUserTurn?.(seededAudio.inputId),
                  ));
              const startIndex = alreadyTranscribedSeed ? seededChunkCount : 0;
              this.queueRealtimeSubtitleReplay(call, bufferedAudio.chunks.slice(startIndex));
            }
            if (replayFailed) {
              this.deps.log?.warn('realtime reconnect audio lost', {
                callId: call.id,
                reason: 'replay_failed',
                replayedBytes,
                totalBytes: bufferedAudio.bytes,
              });
              if (
                this.call === call &&
                this.deps.owner() === call.owner &&
                !call.realtimeReconnecting
              ) {
                this.deps.emit(call.sender, {
                  callId: call.id,
                  inputGeneration: call.inputGeneration,
                  event: { type: 'realtime-reconnect-audio-lost' },
                });
              }
            } else {
              this.deps.log?.info('realtime reconnect audio replayed', {
                callId: call.id,
                chunks: bufferedAudio.chunks.length,
                bytes: replayedBytes,
              });
            }
          }
        }
        if (this.call !== call || call.realtime !== next || next.isStopped()) {
          return;
        }
        const pendingResults = call.pendingRealtimeResults?.splice(0) ?? [];
        for (const item of pendingResults) {
          next.deliverResult(item.taskId, item.text);
        }
        call.dialogue?.requestChatSync?.();
        return;
      } catch {
        next?.stop();
        if (call.pendingRealtime === next) call.pendingRealtime = undefined;
        if (call.sleeping) {
          call.realtimeReconnecting = false;
          call.realtimeStandby = true;
          return;
        }
        const failure = next?.getLastDisconnect() ?? null;
        if (failure && !failure.recoverable) {
          call.realtimeReconnecting = false;
          call.reconnectAudio = undefined;
          if (this.call === call && this.deps.owner() === call.owner) {
            this.deps.log?.warn('realtime reconnect aborted', {
              callId: call.id,
              attempt,
              maxAttempts,
              reason: failure.reason,
              stage: failure.stage,
              ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
              ...(failure.closeCode !== undefined ? { closeCode: failure.closeCode } : {}),
              ...(failure.closeReasonToken ? { closeReasonToken: failure.closeReasonToken } : {}),
              ...(failure.recentServerEvents?.length
                ? { recentServerEvents: failure.recentServerEvents }
                : {}),
              ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
              ...(failure.quotaExceeded ? { quotaExceeded: true } : {}),
            });
            this.deps.emit(call.sender, {
              callId: call.id,
              inputGeneration: call.inputGeneration,
              event: { type: 'error', text: failure.quotaExceeded ? 'quota' : '' },
            });
          }
          return;
        }
        nextAttemptMinDelayMs = failure?.retryAfterMs ?? 0;
        this.deps.log?.warn('realtime reconnect attempt failed', {
          callId: call.id,
          attempt,
          maxAttempts,
          ...(failure?.reason ? { reason: failure.reason } : {}),
          ...(failure?.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
          ...(failure?.closeCode !== undefined ? { closeCode: failure.closeCode } : {}),
          ...(failure?.closeReasonToken ? { closeReasonToken: failure.closeReasonToken } : {}),
          ...(failure?.recentServerEvents?.length
            ? { recentServerEvents: failure.recentServerEvents }
            : {}),
        });
      }
    }

    call.realtimeReconnecting = false;
    call.reconnectAudio = undefined;
    if (this.call === call && this.deps.owner() === call.owner && !call.sleeping) {
      this.deps.log?.warn('realtime reconnect exhausted', {
        callId: call.id,
        maxAttempts,
      });
      this.deps.emit(call.sender, {
        callId: call.id,
        inputGeneration: call.inputGeneration,
        event: { type: 'error', text: '' },
      });
    }
  }

  private clearSubtitleRestartTimer(call: Call): void {
    if (call.subtitleRestartTimer) {
      clearTimeout(call.subtitleRestartTimer);
      call.subtitleRestartTimer = undefined;
    }
  }

  private queueRealtimeSubtitleReplay(call: Call, chunks: ReconnectAudioBuffer['chunks']): void {
    const sidecar = call.subtitleInput;
    if (!sidecar || !chunks.length) return;
    const pending = call.subtitleReplay;
    const replay = pending ?? createReconnectAudioBuffer();
    replay.hasSpeech = true;
    for (const chunk of chunks) appendReconnectAudioChunk(replay, chunk.pcm, chunk.trace);
    if (pending) return;
    call.subtitleReplay = replay;
    void (call.subtitleInputReady ?? Promise.resolve()).then(() => {
      if (call.subtitleReplay !== replay) return;
      call.subtitleReplay = undefined;
      if (this.call !== call || this.deps.owner() !== call.owner) return;
      if (replay.overflowed) {
        this.deps.log?.warn('realtime subtitle replay overflowed', { callId: call.id });
        return;
      }
      for (const chunk of replay.chunks) {
        if (call.subtitleInput !== sidecar) return;
        sidecar.appendAudio(chunk.pcm, chunk.trace);
      }
    });
  }

  private scheduleSubtitleSidecarRecovery(
    call: Call,
    reason: string,
    stage: 'degraded' | 'unavailable',
  ): void {
    if (
      this.call !== call ||
      call.realtimeMuted ||
      call.suspendedForDictation ||
      call.realtimeReconnecting ||
      call.realtimeStandby ||
      call.sleeping ||
      this.deps.owner() !== call.owner
    ) {
      return;
    }
    const delays = this.deps.subtitleReconnectDelaysMs ?? DEFAULT_SUBTITLE_RECONNECT_DELAYS_MS;
    if (
      call.subtitleStartedAt !== undefined &&
      Date.now() - call.subtitleStartedAt >= SUBTITLE_HEALTHY_RESET_MS
    ) {
      call.subtitleRestartAttempts = 0;
    }
    const attempt = (call.subtitleRestartAttempts ?? 0) + 1;
    const maxAttempts = delays.length;
    const willRetry = attempt <= maxAttempts;
    call.subtitleRestartAttempts = attempt;
    this.deps.log?.info(
      stage === 'degraded'
        ? 'realtime subtitle sidecar degraded'
        : 'realtime subtitle sidecar unavailable',
      {
        callId: call.id,
        reason,
        attempt,
        maxAttempts,
        willRetry,
      },
    );
    if (!willRetry) return;
    const delayMs = delays[attempt - 1] ?? 0;
    this.clearSubtitleRestartTimer(call);
    call.subtitleRestartTimer = setTimeout(() => {
      call.subtitleRestartTimer = undefined;
      if (
        this.call !== call ||
        call.realtimeMuted ||
        call.suspendedForDictation ||
        call.realtimeReconnecting ||
        call.realtimeStandby ||
        call.sleeping ||
        call.subtitleInput ||
        this.deps.owner() !== call.owner
      ) {
        return;
      }
      this.startRealtimeSubtitleSidecar(call);
    }, delayMs);
  }

  private startRealtimeSubtitleSidecar(call: Call): Promise<void> {
    this.clearSubtitleRestartTimer(call);
    if (
      this.call !== call ||
      !call.realtime ||
      (call.realtimeProtocol !== 'openai-realtime' && !call.connectionIsGatewayNative) ||
      call.realtimeMuted ||
      call.suspendedForDictation ||
      call.realtimeReconnecting ||
      call.realtimeStandby ||
      call.sleeping ||
      this.deps.owner() !== call.owner
    )
      return Promise.resolve();
    const sidecarGeneration = (call.subtitleInputGeneration ?? 0) + 1;
    call.subtitleInputGeneration = sidecarGeneration;
    call.subtitleFailureReason = undefined;
    call.subtitleStartedAt = Date.now();
    const isCurrent = () =>
      this.call === call &&
      call.subtitleInputGeneration === sidecarGeneration &&
      !call.realtimeMuted &&
      !call.suspendedForDictation &&
      !call.sleeping &&
      this.deps.owner() === call.owner;
    const audioGate = call.skipLocalAudioGate
      ? undefined
      : this.deps.createAudioGate?.(() => undefined);
    const input = new VoiceConversationInput({
      audioGate,
      isCurrent,
      failureDiagnostic: (diag) => {
        if (call.subtitleInputGeneration === sidecarGeneration) {
          call.subtitleFailureReason = diag.reason;
        }
        this.deps.log?.info('realtime subtitle sidecar diagnostic', {
          callId: call.id,
          reason: diag.reason,
          endpointing: diag.endpointing,
          rotating: diag.rotating,
        });
      },
      createProvider: async () => {
        if (!isCurrent()) throw new Error('input_ended');
        return this.deps.createProvider();
      },
      emit: (event) => {
        if (!isCurrent()) return;
        if (event.type === 'draft') {
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event,
          });
          return;
        }
        if (event.type === 'utterance') {
          if (event.text.trim() && !call.realtimeQuestion) {
            try {
              call.dialogue?.sidecarUserTurn?.(event.id, event.text);
            } catch {
            }
          }
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event,
          });
          return;
        }
        if (event.type === 'error') {
          const reason = call.subtitleFailureReason ?? 'upstream_error';
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event: { type: 'draft', text: '' },
          });
          void this.stopRealtimeSubtitleSidecar(call, { preserveRetryState: true });
          this.scheduleSubtitleSidecarRecovery(call, reason, 'degraded');
        }
      },
    });
    call.subtitleInput = input;
    const prevTeardown = call.subtitleInputTeardown ?? Promise.resolve();
    const ready = prevTeardown
      .catch(() => undefined)
      .then(async () => {
        if (!isCurrent() || call.subtitleInput !== input) {
          await input.stop().catch(() => undefined);
          return;
        }
        await input.start();
        if (!isCurrent() || call.subtitleInput !== input) {
          await input.stop().catch(() => undefined);
        }
      })
      .catch(() => {
        if (call.subtitleInput === input) {
          call.subtitleInput = null;
        }
        void input.stop().catch(() => undefined);
        if (isCurrent()) {
          this.scheduleSubtitleSidecarRecovery(
            call,
            call.subtitleFailureReason ?? 'start_failed',
            'unavailable',
          );
        }
      });
    call.subtitleInputReady = ready;
    return ready;
  }

  private async stopRealtimeSubtitleSidecar(
    call: Call,
    options?: { preserveRetryState?: boolean },
  ): Promise<void> {
    if (!options?.preserveRetryState) {
      this.clearSubtitleRestartTimer(call);
    }
    const input = call.subtitleInput;
    call.subtitleInput = null;
    call.subtitleInputReady = undefined;
    call.subtitleReplay = undefined;
    call.subtitleInputGeneration = (call.subtitleInputGeneration ?? 0) + 1;
    call.subtitleInputTeardown = Promise.allSettled([call.subtitleInputTeardown, input?.stop()]);
    await call.subtitleInputTeardown;
  }

  setRealtimeQuestion(sender: VoiceCallSender, id: string, pending: boolean): void {
    const call = this.requireCall(sender, id);
    call.realtimeQuestion = pending;
    if (pending) {
      call.reconnectAudio = undefined;
      call.subtitleReplay = undefined;
    }
    call.realtime?.setQuestion(pending);
  }

  async startPlayback(
    sender: VoiceCallSender,
    selection: VoiceConversationStart,
    messageId?: string,
  ): Promise<{ callId: string; replyText?: string }> {
    return this.open(sender, selection, 'playback', undefined, messageId);
  }

  private async open(
    sender: VoiceCallSender,
    selection: VoiceConversationStart,
    kind: Call['kind'],
    options?: VoiceCallStartOptions,
    messageId?: string,
  ): Promise<{ callId: string; replyText?: string }> {
    if (selection.mode === 'realtime') throw new Error('speech_model_required');
    if (this.call || this.preview || this.deps.hasDictation()) throw new Error('busy');
    if (!this.models().some((model) => voiceModelKey(model) === voiceModelKey(selection)))
      throw new Error('model_unavailable');
    let binding = this.deps.connection(selection);
    let bindingIdentity = JSON.stringify(binding);
    const id = selection.callId;
    const owner = this.deps.owner();
    if (!acquireVoiceConversationLease(id)) throw new Error('busy');
    const observation = messageId ? observeAssistantReply(owner, selection.sessionId, messageId) : undefined;
    const assertCurrent = (): void => {
      if (this.call !== call || this.deps.owner() !== owner) throw new Error('call_ended');
      if (observation && !observation.isSettled()) throw new Error('busy');
    };
    const speech = new SpeechSynthesisQueue(
      () =>
        new SpeechSynthesisSession({
          diagnostic: (event) =>
            this.deps.log?.[event.stage === 'error' ? 'warn' : 'info']('speech transport', {
              callId: id,
              ...event,
            }),
          connection: () => binding,
          prepareConnection: this.deps.prepareConnection ? async () => {
            binding = await this.deps.prepareConnection!(selection);
            bindingIdentity = JSON.stringify(binding);
          } : undefined,
          fetch: this.deps.fetch,
          assertCurrent: () => {
            assertCurrent();
            if (JSON.stringify(this.deps.connection(selection)) !== bindingIdentity)
              throw new Error('connection_changed');
          },
        }),
    );
    const call: Call = {
      id,
      kind,
      owner,
      sender,
      selection,
      exitUtterance: null,
      exitJudgment: null,
      speech,
      replyObservation: observation,
      input: null,
      inputGeneration: 0,
      inputTeardown: Promise.resolve(),
      inputReady: Promise.resolve(),
      skipLocalAudioGate: options?.skipLocalAudioGate === true,
      locale: options?.locale,
      sleepTransition: Promise.resolve(),
    };
    this.call = call;
    const startedAt = Date.now();
    let stage: 'companion' | 'call_record' | 'input' = 'companion';
    this.deps.log?.info('call starting', { callId: id, kind, protocol: binding.protocol });
    try {
      await this.assertTarget(selection.botId, selection.sessionId);
      assertCurrent();
      if (messageId) {
        const replyText = await this.deps.readCompletedReply?.(selection.sessionId, messageId);
        assertCurrent();
        if (!replyText) throw new Error('invalid_reply');
        return { callId: id, replyText };
      }
      if (kind === 'conversation') {
        stage = 'call_record';
        call.dialogue = this.deps.createDialogue?.(
          selection,
          (record) => {
            if (call.owner === this.deps.owner())
              this.deps.emit(sender, { callId: id, event: { type: 'call-record', record } });
          },
          undefined,
          undefined,
          options?.locale,
        );
        await call.dialogue?.start();
        assertCurrent();
        stage = 'input';
        const input = this.createInput(call);
        call.input = input;
        call.inputReady = input.start();
        await call.inputReady;
      }
      assertCurrent();
      if (options?.isWakeAuthorized && !options.isWakeAuthorized())
        throw createIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
      this.deps.log?.info('call ready', { callId: id, elapsedMs: Date.now() - startedAt });
      return { callId: id };
    } catch (error) {
      this.deps.log?.warn('call start failed', { callId: id, stage, elapsedMs: Date.now() - startedAt });
      if (this.call === call) await this.end(sender, id);
      throw error;
    }
  }

  private createInput(call: Call): VoiceConversationInput {
    const inputGeneration = call.inputGeneration;
    const current = () => this.call === call && call.inputGeneration === inputGeneration;
    const audioGate = call.skipLocalAudioGate
      ? undefined
      : this.deps.createAudioGate?.(() => {
          if (!current() || this.deps.owner() !== call.owner) return;
          this.deps.emit(call.sender, { callId: call.id, inputGeneration, event: { type: 'speaker-filtered' } });
        });
    this.deps.log?.info('input filter configured', {
      callId: call.id,
      inputGeneration,
      speakerFilterActive: Boolean(audioGate),
    });
    return new VoiceConversationInput({
      audioGate,
      isCurrent: () => current() && this.deps.owner() === call.owner,
      diagnostic: (event) =>
        this.deps.log?.info('input settled', { callId: call.id, inputGeneration, ...event }),
      blockedDiagnostic: (event) =>
        this.deps.log?.debug('input settlement blocked', { callId: call.id, inputGeneration, ...event }),
      failureDiagnostic: (event) =>
        this.deps.log?.warn('input failed', { callId: call.id, inputGeneration, ...event }),
      createProvider: async () => {
        this.requireCall(call.sender, call.id);
        if (!current()) throw new Error('input_ended');
        return this.deps.createProvider();
      },
      emit: (event) => {
        if (!current()) return;
        if (this.deps.owner() !== call.owner) {
          void this.end(call.sender, call.id);
          return;
        }
        if (
          event.type === 'speech-started' ||
          (event.type === 'draft' && event.text.trim()) ||
          event.type === 'utterance'
        ) {
          call.userSpoke = true;
          this.cancelExitJudgment(call);
          if (event.type === 'utterance' && event.text.length <= SEMANTIC_VOICE_EXIT_MAX_CHARACTERS)
            call.exitUtterance = { id: event.id, text: event.text };
        }
        if (event.type !== 'draft')
          this.deps.log?.[event.type === 'error' ? 'warn' : 'info']('input event', {
            callId: call.id,
            inputGeneration,
            event: event.type,
            ...(event.type === 'utterance'
              ? { utteranceId: event.id, characters: event.text.length }
              : {}),
          });
        this.deps.emit(call.sender, { callId: call.id, inputGeneration, event });
        if (event.type === 'error') void this.stopInput(call);
      },
    });
  }

  private async stopInput(call: Call): Promise<void> {
    this.cancelExitJudgment(call);
    const input = call.input;
    call.input = null;
    ++call.inputGeneration;
    call.inputTeardown = Promise.allSettled([call.inputTeardown, input?.stop()]);
    await call.inputTeardown;
  }

  async setInputMuted(
    sender: VoiceCallSender,
    id: string,
    muted: boolean,
  ): Promise<{ inputGeneration: number }> {
    const call = this.requireCall(sender, id);
    if (call.kind !== 'conversation') throw new Error('playback_only');
    if (call.selection.mode === 'realtime') {
      call.realtimeMuted = muted;
      const inputGeneration = ++call.inputGeneration;
      if (call.suspendedForDictation || call.sleeping) {
        return { inputGeneration };
      }
      if (muted) {
        call.reconnectAudio = undefined;
        call.realtime?.setMuted(true);
        void this.stopRealtimeSubtitleSidecar(call);
      } else {
        call.subtitleRestartAttempts = 0;
        if (call.realtimeStandby || call.realtimeWakePromise) {
          const selection = call.selection as VoiceConversationStart & RealtimeVoiceSelection;
          const assertCurrent = () => {
            if (this.call !== call || this.deps.owner() !== call.owner) throw new Error('call_ended');
          };
          await this.wakeRealtimeFromStandby(call, selection, assertCurrent);
          this.requireCall(sender, id);
          if (!call.realtime) throw new Error('input_ended');
        }
        if (!call.realtimeMuted && !call.suspendedForDictation) {
          call.realtime?.setMuted(false);
          if (!call.subtitleInput) this.startRealtimeSubtitleSidecar(call);
        }
      }
      return { inputGeneration: call.inputGeneration };
    }
    const startedAt = Date.now();
    call.speechMuted = muted;
    if (call.suspendedForDictation || call.sleeping) {
      return { inputGeneration: ++call.inputGeneration };
    }
    if (muted) {
      await this.stopInput(call);
    } else {
      await this.ensureSpeechInput(call);
    }
    this.requireCall(sender, id);
    this.deps.log?.info('input mute changed', {
      callId: id,
      muted,
      inputGeneration: call.inputGeneration,
      elapsedMs: Date.now() - startedAt,
    });
    return { inputGeneration: call.inputGeneration };
  }

  private async ensureSpeechInput(call: Call): Promise<void> {
    if (call.input) {
      await call.inputReady;
      return;
    }
    ++call.inputGeneration;
    const input = this.createInput(call);
    call.input = input;
    call.inputReady = (async () => {
      await call.inputTeardown;
      if (this.call !== call || call.input !== input) throw new Error('input_ended');
      await input.start();
      if (this.call !== call || call.input !== input) throw new Error('input_ended');
    })();
    try {
      await call.inputReady;
    } catch (error) {
      if (call.input === input) await this.stopInput(call);
      throw error;
    }
  }

  async setCallSleeping(
    sender: VoiceCallSender,
    id: string,
    sleeping: boolean,
    isWakeAuthorized?: () => boolean,
  ): Promise<{ inputGeneration: number }> {
    const call = this.requireCall(sender, id);
    if (call.kind !== 'conversation') throw new Error('playback_only');
    call.sleepRequested = sleeping;
    try {
      const transition: Promise<{ inputGeneration: number }> = Promise.allSettled([
        call.sleepTransition,
      ]).then(() => {
        if (!sleeping && isWakeAuthorized && !isWakeAuthorized())
          throw createIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
        return this.transitionCallSleeping(call, isWakeAuthorized);
      });
      call.sleepTransition = transition;
      const result = await transition;
      this.requireCall(sender, id);
      return result;
    } catch (error) {
      if (this.call !== call) throw new Error('call_ended');
      throw error;
    }
  }

  private async transitionCallSleeping(
    call: Call,
    isWakeAuthorized?: () => boolean,
  ): Promise<{ inputGeneration: number }> {
    const sleeping = call.sleepRequested === true;
    if (Boolean(call.sleeping) === sleeping) {
      setVoiceConversationSleeping(call.id, sleeping);
      return { inputGeneration: call.inputGeneration };
    }
    if (sleeping) {
      call.sleeping = true;
      setVoiceConversationSleeping(call.id, true);
      this.cancelExitJudgment(call);
      call.cancelRealtimeReconnect?.();
      call.cancelRealtimeReconnect = undefined;
      call.realtimeReconnecting = false;
      call.reconnectAudio = undefined;
      call.speechMuted = false;
      call.realtimeMuted = false;
      if (call.selection.mode === 'realtime') {
        const session = call.realtime;
        const pending = call.pendingRealtime;
        call.realtime = undefined;
        call.pendingRealtime = undefined;
        pending?.stop();
        session?.stop();
        call.realtimeStandby = true;
        await this.stopRealtimeSubtitleSidecar(call);
      } else {
        await this.stopInput(call);
      }
      ++call.inputGeneration;
      this.deps.log?.info('call entered sleep', {
        callId: call.id,
        mode: call.selection.mode ?? 'speech',
        muted: Boolean(call.selection.mode === 'realtime' ? call.realtimeMuted : call.speechMuted),
      });
      return { inputGeneration: call.inputGeneration };
    }
    call.sleeping = false;
    setVoiceConversationSleeping(call.id, false);
    call.subtitleRestartAttempts = 0;
    if (call.selection.mode === 'realtime') {
      ++call.inputGeneration;
      if (!call.suspendedForDictation) {
        if (call.realtimeStandby || call.realtimeWakePromise) {
          const selection = call.selection as VoiceConversationStart & RealtimeVoiceSelection;
          const assertCurrent = () => {
            if (this.call !== call || this.deps.owner() !== call.owner) throw new Error('call_ended');
          };
          await this.wakeRealtimeFromStandby(call, selection, assertCurrent);
          if (this.call !== call) throw new Error('call_ended');
        }
        if (!call.realtime && !call.realtimeReconnecting && !call.realtimeStandby)
          throw new Error('input_ended');
        if (call.realtime && !call.realtimeMuted && !call.suspendedForDictation) {
          call.realtime.setMuted(false);
          if (!call.subtitleInput) this.startRealtimeSubtitleSidecar(call);
        }
      }
    } else {
      ++call.inputGeneration;
      if (!call.suspendedForDictation) {
        const dictationGeneration = call.dictationGeneration;
        try {
          await this.ensureSpeechInput(call);
        } catch (error) {
          if (this.call === call && isWakeAuthorized && !isWakeAuthorized()) {
            await this.resumeSleepAfterRevokedWake(call);
            throw createIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
          }
          if (
            this.call === call &&
            call.dictationGeneration !== dictationGeneration &&
            (call.suspendedForDictation || call.input || call.speechMuted) &&
            error instanceof Error &&
            error.message === 'input_ended'
          ) {
            this.deps.log?.info('call wake yielded to dictation', { callId: call.id });
          } else {
            throw error;
          }
        }
      }
    }
    if (this.call !== call) throw new Error('call_ended');
    if (!sleeping && isWakeAuthorized && !isWakeAuthorized()) {
      await this.resumeSleepAfterRevokedWake(call);
      throw createIpcError('VOICE_WAKE_REVOKED', 'The wake word trigger is no longer active.');
    }
    this.deps.log?.info('call resumed from sleep', {
      callId: call.id,
      mode: call.selection.mode ?? 'speech',
      muted: Boolean(call.selection.mode === 'realtime' ? call.realtimeMuted : call.speechMuted),
    });
    return { inputGeneration: call.inputGeneration };
  }

  private async resumeSleepAfterRevokedWake(call: Call): Promise<void> {
    if (this.call !== call) return;
    call.sleeping = true;
    setVoiceConversationSleeping(call.id, true);
    call.cancelRealtimeReconnect?.();
    call.cancelRealtimeReconnect = undefined;
    call.realtimeReconnecting = false;
    call.reconnectAudio = undefined;
    if (call.selection.mode === 'realtime') {
      const session = call.realtime;
      const pending = call.pendingRealtime;
      call.realtime = undefined;
      call.pendingRealtime = undefined;
      pending?.stop();
      session?.stop();
      call.realtimeStandby = true;
      await this.stopRealtimeSubtitleSidecar(call);
    } else {
      await this.stopInput(call);
    }
    ++call.inputGeneration;
  }

  canSuspendForDictation(): boolean {
    if (this.preview) return false;
    if (!this.call) return true;
    return this.call.kind === 'conversation';
  }

  async suspendForDictation(): Promise<boolean> {
    if (this.preview) return false;
    const call = this.call;
    if (!call) return true;
    if (call.kind !== 'conversation') return false;
    if (typeof call.sender === 'string') return true;
    if (call.suspendedForDictation) return true;
    call.suspendedForDictation = true;
    call.dictationGeneration = (call.dictationGeneration ?? 0) + 1;
    if (call.sleeping) {
      if (this.call === call && this.deps.owner() === call.owner) {
        this.deps.emit(call.sender, {
          callId: call.id,
          inputGeneration: call.inputGeneration,
          event: { type: 'dictation-suspended', suspended: true },
        });
      }
      return true;
    }
    if (call.selection.mode === 'realtime') {
      ++call.inputGeneration;
      call.reconnectAudio = undefined;
      call.realtime?.setMuted(true);
      void this.stopRealtimeSubtitleSidecar(call);
    } else {
      await this.stopInput(call);
    }
    if (this.call === call && this.deps.owner() === call.owner) {
      this.deps.log?.info('call suspended for dictation', {
        callId: call.id,
        mode: call.selection.mode ?? 'speech',
        wasMuted: Boolean(call.selection.mode === 'realtime' ? call.realtimeMuted : call.speechMuted),
      });
      this.deps.emit(call.sender, {
        callId: call.id,
        inputGeneration: call.inputGeneration,
        event: { type: 'dictation-suspended', suspended: true },
      });
    }
    return true;
  }

  async resumeFromDictation(): Promise<void> {
    const call = this.call;
    if (!call || !call.suspendedForDictation) return;
    call.suspendedForDictation = false;
    if (this.deps.owner() !== call.owner) return;
    if (call.sleeping) {
      this.deps.emit(call.sender, {
        callId: call.id,
        inputGeneration: call.inputGeneration,
        event: { type: 'dictation-suspended', suspended: false },
      });
      return;
    }
    if (call.selection.mode === 'realtime') {
      ++call.inputGeneration;
      const selection = call.selection as VoiceConversationStart & RealtimeVoiceSelection;
      const assertCurrent = () => {
        if (this.call !== call || this.deps.owner() !== call.owner) throw new Error('call_ended');
      };
      if (!call.realtimeMuted) {
        if (call.realtimeStandby || call.realtimeWakePromise) {
          await this.wakeRealtimeFromStandby(call, selection, assertCurrent).catch(() => undefined);
        }
        if (this.call !== call || this.deps.owner() !== call.owner || call.suspendedForDictation) return;
        if (!call.realtime && !call.realtimeReconnecting && !call.realtimeInitialDialing) return;
        if (!call.realtimeMuted && call.realtime) {
          call.realtime.setMuted(false);
          call.subtitleRestartAttempts = 0;
          if (!call.subtitleInput) this.startRealtimeSubtitleSidecar(call);
        }
      } else if (call.realtimeStandby && call.pendingRealtimeResults?.length) {
        void this.wakeRealtimeFromStandby(call, selection, assertCurrent);
      }
    } else if (!call.speechMuted) {
      ++call.inputGeneration;
      const input = this.createInput(call);
      call.input = input;
      call.inputReady = (async () => {
        await call.inputTeardown;
        if (this.call !== call || call.input !== input || call.suspendedForDictation)
          throw new Error('input_ended');
        await input.start();
        if (this.call !== call || call.input !== input || call.suspendedForDictation)
          throw new Error('input_ended');
      })();
      try {
        await call.inputReady;
      } catch {
        if (call.input === input) await this.stopInput(call);
      }
    }
    if (this.call === call && this.deps.owner() === call.owner && !call.suspendedForDictation) {
      this.deps.log?.info('call resumed after dictation', {
        callId: call.id,
        mode: call.selection.mode ?? 'speech',
        muted: Boolean(call.selection.mode === 'realtime' ? call.realtimeMuted : call.speechMuted),
      });
      this.deps.emit(call.sender, {
        callId: call.id,
        inputGeneration: call.inputGeneration,
        event: { type: 'dictation-suspended', suspended: false },
      });
      if (
        call.selection.mode === 'realtime' &&
        call.realtime &&
        !call.realtimeReconnecting &&
        !call.realtimeStandby
      ) {
        call.dialogue?.requestChatSync?.();
      }
    }
  }

  audio(
    sender: VoiceCallSender,
    id: string,
    pcm: ArrayBuffer,
    trace?: AudioTrace,
    inputGeneration = 0,
  ): void {
    const call = this.requireCall(sender, id);
    if (inputGeneration === call.inputGeneration) {
      if (call.sleeping) return;
      if (call.selection.mode === 'realtime') {
        if (call.suspendedForDictation || call.realtimeStandby || call.realtimeMuted) return;
        if (call.realtimeReconnecting) {
          if (!call.realtimeQuestion) {
            call.reconnectAudio ??= createReconnectAudioBuffer();
            appendReconnectAudioChunk(call.reconnectAudio, pcm, trace);
          }
          return;
        }
        call.realtime?.audio(pcm, trace);
        if (call.subtitleReplay) {
          appendReconnectAudioChunk(call.subtitleReplay, pcm, trace);
        } else {
          call.subtitleInput?.appendAudio(pcm, trace);
        }
      } else {
        if (call.suspendedForDictation) return;
        call.input?.appendAudio(pcm, trace);
      }
    }
  }

  finishUtterance(sender: VoiceCallSender, id: string): void {
    this.requireCall(sender, id).input?.finishUtterance(true);
  }

  private cancelExitJudgment(call: Call): void {
    call.exitUtterance = null;
    call.exitJudgment?.abort();
    call.exitJudgment = null;
  }

  async classifyExit(
    sender: VoiceCallSender,
    id: string,
    utteranceId: string,
    inputGeneration: number,
  ): Promise<VoiceExitDecision> {
    const call = this.requireCall(sender, id);
    const utterance = call.exitUtterance;
    if (
      call.kind !== 'conversation' ||
      !call.input ||
      call.inputGeneration !== inputGeneration ||
      !utterance ||
      utterance.id !== utteranceId ||
      !this.deps.classifyExit
    )
      return false;
    this.cancelExitJudgment(call);
    const judgment = new AbortController();
    call.exitJudgment = judgment;
    const isCurrent = () =>
      this.call === call &&
      call.exitJudgment === judgment &&
      !judgment.signal.aborted &&
      call.input !== null &&
      call.inputGeneration === inputGeneration &&
      this.deps.owner() === call.owner;
    try {
      const shouldExit = await this.deps.classifyExit({
        callId: id,
        botId: call.selection.botId,
        sessionId: call.selection.sessionId,
        text: utterance.text,
        signal: judgment.signal,
        isCurrent,
      });
      return isCurrent() && (shouldExit === true || shouldExit === 'submit_then_exit')
        ? shouldExit
        : false;
    } catch {
      return false;
    } finally {
      if (call.exitJudgment === judgment) call.exitJudgment = null;
    }
  }

  async speak(
    sender: VoiceCallSender,
    id: string,
    requestId: string,
    text: string,
    streaming = false,
  ): Promise<SpeechStartResult> {
    const call = this.requireCall(sender, id);
    if (call.sleeping) throw new Error('call_sleeping');
    if (!call.speech || call.selection.mode === 'realtime') throw new Error('speech_model_required');
    if (streaming && (this.deps.hasReplyHook?.() ?? true)) {
      this.deps.log?.info('speech deferred', { callId: id, requestId, reason: 'reply_hook' });
      return { deferred: true };
    }
    return call.speech.start({
      requestId,
      text,
      modelId: call.selection.modelId,
      voice: call.selection.voice,
      speed: call.selection.speed,
    });
  }

  readSpeech(
    sender: VoiceCallSender,
    id: string,
    requestId: string,
  ): Promise<{ pcm: ArrayBuffer; done: boolean }> {
    const call = this.requireCall(sender, id);
    if (call.sleeping) return Promise.resolve({ pcm: new ArrayBuffer(0), done: true });
    if (call.selection.mode === 'realtime') {
      if (!call.realtime || call.realtimeReconnecting) {
        return Promise.resolve({ pcm: new ArrayBuffer(0), done: true });
      }
      return call.realtime.read(requestId);
    }
    return call.speech!.read(requestId);
  }

  realtimeOutputSequence(sender: VoiceCallSender, id: string, itemId: string): number | undefined {
    return this.requireCall(sender, id).realtime?.outputSequence(itemId);
  }

  interrupt(sender: VoiceCallSender, id: string, position?: RealtimePlaybackPosition, throughResponse?: number): void {
    const call = this.requireCall(sender, id);
    if (call.selection.mode === 'realtime') call.realtime?.interrupt(position, throughResponse);
    else call.speech?.cancel();
  }

  async promoteTurn(sender: VoiceCallSender, id: string, inputId: string): Promise<boolean> {
    const call = this.requireCall(sender, id);
    if (call.sleeping) return false;
    return call.dialogue?.promote(inputId) ?? false;
  }

  submitRealtimeText(sender: VoiceCallSender, id: string, text: string): boolean {
    const call = this.requireCall(sender, id);
    if (call.kind !== 'conversation' || call.selection.mode !== 'realtime' ||
      call.realtimeQuestion || call.realtimeReconnecting || call.suspendedForDictation ||
      call.sleeping) return false;
    call.realtime?.interrupt();
    const accepted = call.realtime?.sendTextTurn(text) != null;
    if (accepted) call.userSpoke = true;
    return accepted;
  }

  async submitTurn(sender: VoiceCallSender, id: string, inputId: string, text: string, forceHandoff: boolean): Promise<boolean> {
    const call = this.requireCall(sender, id);
    if (call.sleeping) return false;
    if (call.selection.mode === 'realtime') return false;
    if (!call.dialogue || call.kind !== "conversation") return false;
    call.userSpoke = true;
    return typeof sender === 'number'
      ? call.dialogue.submit(inputId, text, forceHandoff, true)
      : call.dialogue.submit(inputId, text, forceHandoff);
  }

  playOpeningGreeting(sender: VoiceCallSender, id: string): VoiceOpeningGreetingResult {
    const call = this.requireCall(sender, id);
    if (call.kind !== 'conversation') return { played: false };
    if (call.openingGreetingTriggered) return { played: false };
    const enabled =
      this.deps.getSettings?.().defaultOpeningGreetingOverride ??
      DEFAULT_VOICE_CALL_OPENING_GREETING;
    if (!enabled) return { played: false };
    if (
      call.userSpoke ||
      call.suspendedForDictation ||
      call.sleeping ||
      call.realtimeMuted ||
      call.speechMuted ||
      call.realtimeQuestion ||
      call.realtimeReconnecting ||
      call.realtimeStandby
    ) {
      call.openingGreetingTriggered = true;
      return { played: false };
    }
    call.openingGreetingTriggered = true;
    const text =
      call.dialogue?.openingGreetingText() ??
      buildVoiceOpeningGreeting({
        companionName: 'Cindy',
        identity: '',
        locale: call.locale,
      });
    if (call.selection.mode === 'realtime') {
      const played = call.realtime?.speakOpeningGreeting(text) ?? false;
      return { played, ...(played ? { text } : {}) };
    }
    call.dialogue?.recordOpeningGreeting(text);
    return { played: true, text };
  }

  async end(sender: VoiceCallSender, id?: string): Promise<void> {
    if (!id) this.stopPreview(sender);
    const call = this.call;
    if (!call || call.sender !== sender || (id && call.id !== id)) return;
    this.call = null;
    call.inputGeneration += 1;
    call.replyObservation?.release();
    call.cancelRealtimeReconnect?.();
    this.clearSubtitleRestartTimer(call);
    call.realtimeReconnecting = false;
    call.realtimeStandby = false;
    call.sleeping = false;
    call.sleepRequested = false;
    call.suspendedForDictation = false;
    call.pendingRealtimeResults = undefined;
    call.reconnectAudio = undefined;
    this.deps.log?.info('call ended', { callId: call.id });
    this.deps.emit(call.sender, { callId: call.id, event: { type: 'ended' } });
    call.speech?.cancel();
    call.pendingRealtime?.stop();
    call.realtime?.stop();
    const dialogueClosed = call.dialogue?.end();
    try {
      await Promise.allSettled([
        this.stopInput(call),
        this.stopRealtimeSubtitleSidecar(call),
        dialogueClosed,
      ]);
    } catch {
    } finally {
      releaseVoiceConversationLease(call.id);
    }
  }

  private requireCall(sender: VoiceCallSender, id: string): Call {
    const call = this.call;
    if (!call || call.sender !== sender || call.id !== id) throw new Error('call_ended');
    if (call.owner !== this.deps.owner()) {
      void this.end(sender, id);
      throw new Error('call_ended');
    }
    return call;
  }
}
