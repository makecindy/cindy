import type { CompanionCallDialogue } from './dialogue.js';
import { RealtimeVoicePreview } from './realtimePreview.js';
import { RealtimeVoiceSession, type RealtimeDisconnectInfo } from './realtimeSession.js';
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
  voiceModelKey,
  type SpeechModelSelection,
  type SpeechPreviewStart,
  type SpeechVoiceCatalog,
  type SpeechStartResult,
  type SpeechAudioResult,
  type VoiceExitDecision,
} from '../../shared/voiceConversation.js';
import type {
  VoiceConversationEvent,
  VoiceConversationModel,
  VoiceConversationStart,
} from '../../shared/voiceConversation.js';
import { acquireVoiceConversationLease, releaseVoiceConversationLease } from './lease.js';
import { SpeechSynthesisSession, type SpeechConnection } from './speech.js';
import { SpeechSynthesisQueue } from './speechQueue.js';
import { loadSpeechVoices } from './voices.js';
import type { Logger } from '../logger.js';
import type { VoiceExitClassification } from './semanticExit.js';
import { SEMANTIC_VOICE_EXIT_MAX_CHARACTERS } from './semanticExitConfig.js';

const DEFAULT_REALTIME_RECONNECT_DELAYS_MS = [1_000, 2_500, 5_000] as const;

export type VoiceCallSender = number | string;

export type VoiceCallStartOptions = {
  /** Remote mobile controllers run their own local speaker gate before uplink. */
  skipLocalAudioGate?: boolean;
  /** Optional controller UI locale override for dialogue prompts/formatting. */
  locale?: string;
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
  realtime?: RealtimeVoiceSession;
  pendingRealtime?: RealtimeVoiceSession;
  realtimeProtocol?: RealtimeProtocol;
  realtimeMuted?: boolean;
  realtimeQuestion?: boolean;
  realtimeReconnecting?: boolean;
  cancelRealtimeReconnect?: () => void;
  realtimeConnectionIdentity?: string;
  pendingRealtimeResults?: Array<{ taskId: string; text: string }>;
  subtitleInput?: VoiceConversationInput | null;
  subtitleInputGeneration?: number;
  subtitleInputTeardown?: Promise<unknown>;
  skipLocalAudioGate?: boolean;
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

/** One local call or message playback owns the voice lease. Cancellation invalidates pending work. */
export class VoiceConversationService {
  private call: Call | null = null;
  private preview: Preview | null = null;

  constructor(
    private readonly deps: {
      owner(): string;
      hasDictation(): boolean;
      assertCompanion(botId: string, sessionId: string): Promise<void>;
      models(): VoiceConversationModel[];
      createDialogue?(
        selection: VoiceConversationStart,
        emit: (record: import('@cindy/maker-core').VoiceCallRecord) => void,
        nativeResult?: (taskId: string, text: string) => void,
        nativeProgress?: (
          taskId: string,
          progress: import('@cindy/maker-core').VoiceCallTaskProgress,
        ) => boolean | void,
        locale?: string,
      ): CompanionCallDialogue;
      realtimeConnection?(selection: RealtimeVoiceSelection): RealtimeConnection;
      realtimeReconnectDelaysMs?: readonly number[];
      createProvider(): Promise<AsrProvider>;
      createAudioGate?(onFiltered: () => void): AudioGate | undefined;
      connection(selection: SpeechModelSelection): SpeechConnection;
      prepareConnection?(selection: SpeechModelSelection): Promise<SpeechConnection>;
      fetch: typeof fetch;
      hasReplyHook?(): boolean;
      classifyExit?(input: VoiceExitClassification): Promise<VoiceExitDecision>;
      emit(sender: VoiceCallSender, event: VoiceConversationEvent): void;
      log?: Pick<Logger, 'debug' | 'info' | 'warn'>;
    },
  ) {}

  isBusy(): boolean {
    return Boolean(this.call || this.preview || this.deps.hasDictation());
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
      });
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

  /** Audition the selected model under the existing playback-only lease. */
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
    // A crashed/hidden renderer must not retain the global voice lease indefinitely.
    preview.timer = setTimeout(() => this.stopPreview(sender, preview.id), 60_000);
    try {
      await this.deps.assertCompanion(selection.botId, selection.sessionId);
      return await preview.speech.start({
        requestId: preview.id,
        modelId: selection.modelId,
        voice: selection.voice,
        speed: selection.mode === 'realtime' ? undefined : selection.speed,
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
  ): Promise<{ callId: string }> {
    if (selection.mode === 'realtime') return this.openRealtime(sender, selection, options);
    return this.open(sender, selection, 'conversation');
  }

  private async openRealtime(
    sender: VoiceCallSender,
    selection: VoiceConversationStart & RealtimeVoiceSelection,
    options?: VoiceCallStartOptions,
  ): Promise<{ callId: string }> {
    if (this.call || this.preview || this.deps.hasDictation()) throw new Error('busy');
    if (!this.deps.realtimeConnection) throw new Error('model_unavailable');
    const initialConnection = this.deps.realtimeConnection(selection);
    const id = selection.callId, owner = this.deps.owner();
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
      realtimeMuted: false,
      realtimeQuestion: false,
      realtimeReconnecting: false,
      realtimeConnectionIdentity: JSON.stringify(initialConnection),
      subtitleInput: null,
      subtitleInputGeneration: 0,
      subtitleInputTeardown: Promise.resolve(),
      skipLocalAudioGate: options?.skipLocalAudioGate === true,
    };
    this.call = call;
    const assertCurrent = () => {
      if (this.call !== call || this.deps.owner() !== owner) throw new Error('call_ended');
    };
    try {
      await this.deps.assertCompanion(selection.botId, selection.sessionId);
      assertCurrent();
      call.dialogue = this.deps.createDialogue?.(
        selection,
        (record) => {
          if (this.call === call && this.deps.owner() === owner)
            this.deps.emit(sender, { callId: id, event: { type: 'call-record', record } });
        },
        (taskId, text) => {
          if (call.realtime && !call.realtimeReconnecting) {
            if (call.realtime.deliverResult(taskId, text)) return;
          }
          if (this.call === call && this.deps.owner() === owner) {
            const pending = (call.pendingRealtimeResults ??= []);
            if (!pending.some((item) => item.taskId === taskId)) {
              pending.push({ taskId, text });
            }
          }
        },
        (taskId, progress) =>
          !call.realtimeReconnecting ? (call.realtime?.deliverProgress(taskId, progress) ?? false) : false,
        options?.locale,
      );
      if (!call.dialogue) throw new Error('call_context_unavailable');
      await call.dialogue.start();
      assertCurrent();
      call.realtime = this.createRealtimeSession(
        call,
        selection,
        call.dialogue.nativeContext(),
        assertCurrent,
      );
      await call.realtime.start();
      assertCurrent();
      this.startRealtimeSubtitleSidecar(call);
      return { callId: id };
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
  ): RealtimeVoiceSession {
    let session!: RealtimeVoiceSession;
    session = new RealtimeVoiceSession({
      selection,
      connection: () => this.deps.realtimeConnection!(selection),
      assertCurrent,
      reference,
      transcriptionPrompt: call.dialogue!.nativeTranscriptionPrompt?.() || undefined,
      transcriptionLanguage: call.dialogue!.nativeTranscriptionLanguage?.() || undefined,
      log: this.deps.log,
      beginTurn: (itemId, role) => call.dialogue!.beginNativeTurn(itemId, role),
      turn: (itemId, role, text, complete) => call.dialogue!.nativeTurn(itemId, role, text, complete),
      handoff: (inputId, supplement, request) =>
        call.dialogue!.nativeHandoff(inputId, supplement, request),
      interrupted: (itemId) => call.dialogue!.nativeInterrupt(itemId),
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
        void this.reconnectRealtime(call, selection, assertCurrent, info);
        return true;
      },
    });
    return session;
  }

  private async reconnectRealtime(
    call: Call,
    selection: VoiceConversationStart & RealtimeVoiceSelection,
    assertCurrent: () => void,
    info: RealtimeDisconnectInfo,
  ): Promise<void> {
    if (call.realtimeReconnecting) return;
    const delays = this.deps.realtimeReconnectDelaysMs ?? DEFAULT_REALTIME_RECONNECT_DELAYS_MS;
    const maxAttempts = delays.length;
    call.realtimeReconnecting = true;
    call.realtime = undefined;
    this.deps.log?.warn('realtime reconnect started', {
      callId: call.id,
      reason: info.reason,
      closeCode: info.closeCode,
      errorCode: info.errorCode,
      uptimeMs: info.uptimeMs,
      maxAttempts,
    });

    const isStillOwned = (): boolean => {
      if (this.call !== call || this.deps.owner() !== call.owner) return false;
      try {
        return JSON.stringify(this.deps.realtimeConnection!(selection)) === call.realtimeConnectionIdentity;
      } catch {
        return false;
      }
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!isStillOwned()) {
        call.realtimeReconnecting = false;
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
      const delayMs = delays[attempt - 1] ?? 0;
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
        const reference = call.dialogue!.nativeReconnectContext?.() ?? call.dialogue!.nativeContext();
        next = this.createRealtimeSession(call, selection, reference, assertCurrent);
        call.pendingRealtime = next;
        await next.start();
        if (call.pendingRealtime === next) call.pendingRealtime = undefined;
        if (!isStillOwned()) {
          next.stop();
          call.realtimeReconnecting = false;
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
        call.realtimeReconnecting = false;
        if (call.realtimeMuted) next.setMuted(true);
        if (call.realtimeQuestion) next.setQuestion(true);
        this.deps.log?.info('realtime reconnected', {
          callId: call.id,
          attempt,
          maxAttempts,
        });
        this.deps.emit(call.sender, {
          callId: call.id,
          inputGeneration: call.inputGeneration,
          event: { type: 'realtime-reconnected' },
        });
        if (!call.subtitleInput && !call.realtimeMuted) {
          this.startRealtimeSubtitleSidecar(call);
        }
        const pendingResults = call.pendingRealtimeResults?.splice(0) ?? [];
        for (const item of pendingResults) {
          next.deliverResult(item.taskId, item.text);
        }
        return;
      } catch {
        next?.stop();
        if (call.pendingRealtime === next) call.pendingRealtime = undefined;
        this.deps.log?.warn('realtime reconnect attempt failed', {
          callId: call.id,
          attempt,
          maxAttempts,
        });
      }
    }

    call.realtimeReconnecting = false;
    if (this.call === call && this.deps.owner() === call.owner) {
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

  /**
   * Best-effort passive ASR sidecar for OpenAI Realtime calls (where upstream
   * `input.transcription` is disabled). Reuses the existing local dictation ASR
   * chain (e.g. Volcengine SAUC + personal dictionary) purely for live/final
   * user subtitles, question-card voice answers, and local exit commands.
   * Failures never disrupt or block the realtime call.
   */
  private startRealtimeSubtitleSidecar(call: Call): void {
    if (
      this.call !== call ||
      call.realtimeProtocol !== 'openai-realtime' ||
      call.realtimeMuted ||
      this.deps.owner() !== call.owner
    )
      return;
    const sidecarGeneration = (call.subtitleInputGeneration ?? 0) + 1;
    call.subtitleInputGeneration = sidecarGeneration;
    const isCurrent = () =>
      this.call === call &&
      call.subtitleInputGeneration === sidecarGeneration &&
      !call.realtimeMuted &&
      this.deps.owner() === call.owner;
    // Reuse voiceprint filtering without double-emitting `speaker-filtered`
    // (RealtimeVoiceSession already emits that notice). Remote mobile calls
    // filter audio locally on the phone before uplink.
    const audioGate = call.skipLocalAudioGate
      ? undefined
      : this.deps.createAudioGate?.(() => undefined);
    const input = new VoiceConversationInput({
      audioGate,
      isCurrent,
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
              /* Sidecar transcript updates must never fail the live call. */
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
          this.deps.log?.info('realtime subtitle sidecar degraded', { callId: call.id });
          this.deps.emit(call.sender, {
            callId: call.id,
            inputGeneration: call.inputGeneration,
            event: { type: 'draft', text: '' },
          });
          void this.stopRealtimeSubtitleSidecar(call);
        }
      },
    });
    call.subtitleInput = input;
    const prevTeardown = call.subtitleInputTeardown ?? Promise.resolve();
    void prevTeardown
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
        this.deps.log?.info('realtime subtitle sidecar unavailable', { callId: call.id });
      });
  }

  private async stopRealtimeSubtitleSidecar(call: Call): Promise<void> {
    const input = call.subtitleInput;
    call.subtitleInput = null;
    call.subtitleInputGeneration = (call.subtitleInputGeneration ?? 0) + 1;
    call.subtitleInputTeardown = Promise.allSettled([call.subtitleInputTeardown, input?.stop()]);
    await call.subtitleInputTeardown;
  }

  setRealtimeQuestion(sender: VoiceCallSender, id: string, pending: boolean): void {
    const call = this.requireCall(sender, id);
    call.realtimeQuestion = pending;
    call.realtime?.setQuestion(pending);
  }

  async startPlayback(
    sender: VoiceCallSender,
    selection: VoiceConversationStart,
  ): Promise<{ callId: string }> {
    return this.open(sender, selection, 'playback');
  }

  private async open(
    sender: VoiceCallSender,
    selection: VoiceConversationStart,
    kind: Call['kind'],
  ): Promise<{ callId: string }> {
    if (selection.mode === 'realtime') throw new Error('speech_model_required');
    if (this.call || this.preview || this.deps.hasDictation()) throw new Error('busy');
    if (!this.models().some((model) => voiceModelKey(model) === voiceModelKey(selection)))
      throw new Error('model_unavailable');
    let binding = this.deps.connection(selection);
    let bindingIdentity = JSON.stringify(binding);
    const id = selection.callId;
    const owner = this.deps.owner();
    if (!acquireVoiceConversationLease(id)) throw new Error('busy');
    const assertCurrent = (): void => {
      if (this.call?.id !== id || this.deps.owner() !== owner) throw new Error('call_ended');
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
            // Resolving the selected binding rechecks its current catalog, route and key.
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
      input: null,
      inputGeneration: 0,
      inputTeardown: Promise.resolve(),
      inputReady: Promise.resolve(),
    };
    this.call = call;
    const startedAt = Date.now();
    let stage: 'companion' | 'call_record' | 'input' = 'companion';
    this.deps.log?.info('call starting', { callId: id, kind, protocol: binding.protocol });
    try {
      await this.deps.assertCompanion(selection.botId, selection.sessionId);
      assertCurrent();
      if (kind === 'conversation') {
        stage = 'call_record';
        call.dialogue = this.deps.createDialogue?.(selection, record => {
          if (call.owner === this.deps.owner()) this.deps.emit(sender, { callId: id, event: { type: 'call-record', record } });
        });
        await call.dialogue?.start();
        assertCurrent();
        stage = 'input';
        const input = this.createInput(call);
        call.input = input;
        call.inputReady = input.start();
        await call.inputReady;
      }
      assertCurrent();
      this.deps.log?.info('call ready', { callId: id, elapsedMs: Date.now() - startedAt });
      return { callId: id };
    } catch (error) {
      this.deps.log?.warn('call start failed', { callId: id, stage, elapsedMs: Date.now() - startedAt });
      await this.end(sender, id);
      throw error;
    }
  }

  private createInput(call: Call): VoiceConversationInput {
    const inputGeneration = call.inputGeneration;
    const current = () => this.call === call && call.inputGeneration === inputGeneration;
    const audioGate = this.deps.createAudioGate?.(() => {
      // Muted speech never reaches ASR, so only this notice tells the user why.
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
          this.cancelExitJudgment(call);
          // Only the most recent ASR final is eligible, once. The renderer
          // supplies its ID, never an arbitrary prompt or a provider route.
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
        // The renderer decides whether a capture failure ends the call. A failed
        // unmute must leave an already playing reply and its TTS transport alive.
        if (event.type === 'error') void this.stopInput(call);
      },
    });
  }

  private async stopInput(call: Call): Promise<void> {
    this.cancelExitJudgment(call);
    const input = call.input;
    call.input = null;
    ++call.inputGeneration;
    // stop() invalidates the input immediately and disposes a late allocation
    // when it arrives. Do not block End on an outstanding provider dial.
    call.inputTeardown = Promise.allSettled([call.inputTeardown, input?.stop()]);
    await call.inputTeardown;
  }

  /** Keep the call, reply ownership and synthesis queue while releasing only ASR. */
  async setInputMuted(
    sender: VoiceCallSender,
    id: string,
    muted: boolean,
  ): Promise<{ inputGeneration: number }> {
    const call = this.requireCall(sender, id);
    if (call.kind !== 'conversation') throw new Error('playback_only');
    if (call.selection.mode === 'realtime') {
      call.realtimeMuted = muted;
      call.realtime?.setMuted(muted);
      const inputGeneration = ++call.inputGeneration;
      if (muted) void this.stopRealtimeSubtitleSidecar(call);
      else this.startRealtimeSubtitleSidecar(call);
      return { inputGeneration };
    }
    const startedAt = Date.now();
    if (muted) {
      await this.stopInput(call);
    } else if (call.input) {
      await call.inputReady;
    } else {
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
    this.requireCall(sender, id);
    this.deps.log?.info('input mute changed', {
      callId: id,
      muted,
      inputGeneration: call.inputGeneration,
      elapsedMs: Date.now() - startedAt,
    });
    return { inputGeneration: call.inputGeneration };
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
      if (call.selection.mode === 'realtime') {
        call.realtime?.audio(pcm, trace);
        if (!call.realtimeMuted && !call.realtimeReconnecting) {
          call.subtitleInput?.appendAudio(pcm, trace);
        }
      } else {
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
      // Fail open on unknown results; never treat a nonempty payload as EXIT.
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
    if (!call.speech || call.selection.mode === 'realtime') throw new Error('speech_model_required');
    // The pending UI flag is set only after done. Check the actual hook before
    // every incremental request so unprocessed text never bypasses that boundary.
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
    if (call.selection.mode === 'realtime') {
      if (!call.realtime || call.realtimeReconnecting) {
        return Promise.resolve({ pcm: new ArrayBuffer(0), done: true });
      }
      return call.realtime.read(requestId);
    }
    return call.speech!.read(requestId);
  }

  interrupt(sender: VoiceCallSender, id: string, position?: RealtimePlaybackPosition, throughResponse?: number): void {
    const call = this.requireCall(sender, id);
    if (call.selection.mode === 'realtime') call.realtime?.interrupt(position, throughResponse);
    else call.speech?.cancel();
  }

  async promoteTurn(sender: VoiceCallSender, id: string, inputId: string): Promise<boolean> {
    return this.requireCall(sender, id).dialogue?.promote(inputId) ?? false;
  }

  async submitTurn(sender: VoiceCallSender, id: string, inputId: string, text: string, forceHandoff: boolean): Promise<boolean> {
    const call = this.requireCall(sender, id);
    if (call.selection.mode === 'realtime') return false;
    if (!call.dialogue || call.kind !== "conversation") return false;
    return call.dialogue.submit(inputId, text, forceHandoff);
  }

  async end(sender: VoiceCallSender, id?: string): Promise<void> {
    if (!id) this.stopPreview(sender);
    const call = this.call;
    if (!call || call.sender !== sender || (id && call.id !== id)) return;
    this.call = null;
    call.cancelRealtimeReconnect?.();
    call.realtimeReconnecting = false;
    call.pendingRealtimeResults = undefined;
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
      /* Ownership release must survive provider teardown. */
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
