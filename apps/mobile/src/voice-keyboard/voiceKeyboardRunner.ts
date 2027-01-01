import {
  createMobileVoiceControllerSession,
  type MobileVoiceControllerSession,
} from '@/session/mobileVoiceController';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  MobileCindyVoiceRunContext,
  createMobileCindyVoiceCredential,
} from '@/session/mobileCindyVoiceSession';
import {
  buildMobileVoiceRefinementContext,
  MobileLiteLlmTextModelClient,
} from '@/session/mobileVoiceInput';
import { startMobileRealtimeAudio } from '@/session/mobileRealtimeAudio';
import { readCachedMobileVoiceDictionary } from '@/session/mobileVoiceDictionaryCache';
import {
  createVoiceKeyboardState,
  VOICE_KEYBOARD_DEFAULT_ARM_SECONDS,
  VOICE_KEYBOARD_HOST_DEVICE_ID,
  type VoiceKeyboardCommand,
  type VoiceKeyboardDeliveryMode,
  type VoiceKeyboardState,
  type VoiceKeyboardTargetLanguage,
} from './protocol';
import { SwitchableVoiceKeyboardRefiner } from './translationPrompt';
import type { ApiFetchOptions } from '@/api/client';

export interface VoiceKeyboardNativeBridge {
  armBackgroundAudio(durationSeconds: number): number;
  disarmBackgroundAudio(): void;
  getArmedUntilMs(): number;
  setAudioCaptureActive(active: boolean): void;
  publishState(json: string): boolean;
}

export interface VoiceKeyboardRunnerDeps {
  native: VoiceKeyboardNativeBridge;
  isAuthenticated: () => boolean;
  getAccessToken: () => Promise<string | null>;
  refreshAccessToken: () => Promise<string | null>;
  apiFetch: <T>(path: string, options: Omit<ApiFetchOptions, 'token'>) => Promise<T>;
  createSession?: typeof createMobileVoiceControllerSession;
  createVoiceContext?: (language: string | undefined) => MobileCindyVoiceRunContext;
  armDurationSeconds?: number;
  refinementIdleTimeoutMs?: number;
  now?: () => number;
}

const DEFAULT_MODE_SWITCH_REFINE_IDLE_TIMEOUT_MS = 8_000;

interface ActiveCapture {
  commandId: string;
  generation: number;
  session: MobileVoiceControllerSession;
  refiner: SwitchableVoiceKeyboardRefiner;
  initialDeliveryMode: VoiceKeyboardDeliveryMode;
  initialTargetLanguage: VoiceKeyboardTargetLanguage;
  deliveryMode: VoiceKeyboardDeliveryMode;
  targetLanguage: VoiceKeyboardTargetLanguage;
  captureReleased: boolean;
  rawSubmittedText: string;
  settled: string;
  pending: string;
  level: number;
}

interface PendingFinalization {
  commandId: string;
  generation: number;
  session: MobileVoiceControllerSession;
}

interface PendingStart {
  commandId: string;
  generation: number;
}

export class VoiceKeyboardRunner {
  private activeCapture: ActiveCapture | null = null;
  private pendingStart: PendingStart | null = null;
  private pendingFinalization: PendingFinalization | null = null;
  private captureGeneration = 0;
  private lastHandledCommandKey: string | null = null;
  private readonly armDurationSeconds: number;
  private readonly refinementIdleTimeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: VoiceKeyboardRunnerDeps) {
    this.armDurationSeconds = deps.armDurationSeconds ?? VOICE_KEYBOARD_DEFAULT_ARM_SECONDS;
    this.refinementIdleTimeoutMs = deps.refinementIdleTimeoutMs ?? DEFAULT_MODE_SWITCH_REFINE_IDLE_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  arm(): number {
    const armedUntilMs = this.deps.native.armBackgroundAudio(this.armDurationSeconds);
    this.publish(createVoiceKeyboardState({
      armedUntilMs,
      phase: 'idle',
      updatedAtMs: this.now(),
    }));
    return armedUntilMs;
  }

  disarm(): void {
    this.deps.native.disarmBackgroundAudio();
    this.publish(createVoiceKeyboardState({
      armedUntilMs: 0,
      phase: 'idle',
      updatedAtMs: this.now(),
    }));
  }

  publishIdle(): void {
    this.publish(createVoiceKeyboardState({
      armedUntilMs: this.deps.native.getArmedUntilMs(),
      phase: 'idle',
      updatedAtMs: this.now(),
    }));
  }

  async handleCommand(command: VoiceKeyboardCommand): Promise<void> {
    const dedupeKey = `${command.id}:${command.action}:${command.sentAtMs}`;
    if (dedupeKey === this.lastHandledCommandKey) return;
    this.lastHandledCommandKey = dedupeKey;

    switch (command.action) {
      case 'ping':
        this.publishCurrentStatus();
        return;
      case 'start':
        await this.startCapture(command);
        return;
      case 'stop':
        await this.stopCapture(command);
        return;
      case 'cancel':
        await this.cancelCapture(command.id);
        return;
      case 'translate_text':
        await this.translateText(command);
        return;
    }
  }

  async dispose(): Promise<void> {
    this.captureGeneration += 1;
    const active = this.activeCapture;
    const pending = this.pendingFinalization;
    this.activeCapture = null;
    this.pendingStart = null;
    this.pendingFinalization = null;
    if (active) {
      await active.session.cancel().catch(() => undefined);
    }
    if (pending && pending.session !== active?.session) {
      await pending.session.cancel().catch(() => undefined);
    }
    this.deps.native.setAudioCaptureActive(false);
  }

  private publishCurrentStatus(): void {
    const armedUntilMs = this.deps.native.getArmedUntilMs();
    if (this.activeCapture) {
      this.publish(createVoiceKeyboardState({
        armedUntilMs,
        phase: 'listening',
        commandId: this.activeCapture.commandId,
        settled: this.activeCapture.settled,
        pending: this.activeCapture.pending,
        level: this.activeCapture.level,
        targetLanguage: this.activeCapture.targetLanguage,
        updatedAtMs: this.now(),
      }));
      return;
    }
    this.publish(createVoiceKeyboardState({
      armedUntilMs,
      phase: 'idle',
      updatedAtMs: this.now(),
    }));
  }

  private async startCapture(command: VoiceKeyboardCommand): Promise<void> {
    if (!this.deps.isAuthenticated()) {
      this.publishError(command.id, 'Please sign in to Cindy first.');
      return;
    }
    const generation = ++this.captureGeneration;
    const previousActive = this.activeCapture;
    const previousPending = this.pendingFinalization;
    this.activeCapture = null;
    this.pendingFinalization = null;
    this.pendingStart = { commandId: command.id, generation };
    if (previousActive) {
      await previousActive.session.cancel().catch(() => undefined);
    }
    if (previousPending && previousPending.session !== previousActive?.session) {
      await previousPending.session.cancel().catch(() => undefined);
    }
    if (this.captureGeneration !== generation) {
      if (this.pendingStart?.generation === generation) {
        this.pendingStart = null;
      }
      return;
    }
    if (this.pendingStart?.generation === generation) {
      this.pendingStart = null;
    }

    const armedUntilMs = this.deps.native.armBackgroundAudio(this.armDurationSeconds);
    this.deps.native.setAudioCaptureActive(true);

    const credential = createMobileCindyVoiceCredential(VOICE_KEYBOARD_HOST_DEVICE_ID);
    const voiceContext = this.createVoiceContext(credential.settings?.language);
    const refiner = new SwitchableVoiceKeyboardRefiner(
      {
        client: new MobileLiteLlmTextModelClient({
          requestTargetProvider: (requestOptions) =>
            voiceContext.createRefinerTarget(CINDY_MANAGED_REFINER_PROVIDER, requestOptions),
        }),
        model: CINDY_MANAGED_REFINER_PROVIDER,
        promptCacheScope: `voice-keyboard:${VOICE_KEYBOARD_HOST_DEVICE_ID}`,
        contextProvider: () => buildMobileVoiceRefinementContext(credential, {
          refinementContext: command.contextBefore
            ? { selectionBefore: command.contextBefore }
            : undefined,
          dictionaryEntries: readCachedMobileVoiceDictionary(credential.hostDeviceId),
        }),
      },
      command.deliveryMode,
      command.targetLanguage,
    );

    let draftText = '';
    const createSession = this.deps.createSession ?? createMobileVoiceControllerSession;
    const capture: ActiveCapture = {
      commandId: command.id,
      generation,
      session: null as unknown as MobileVoiceControllerSession,
      refiner,
      initialDeliveryMode: command.deliveryMode,
      initialTargetLanguage: command.targetLanguage,
      deliveryMode: command.deliveryMode,
      targetLanguage: command.targetLanguage,
      captureReleased: false,
      rawSubmittedText: '',
      settled: '',
      pending: '',
      level: 0,
    };

    const session = createSession({
      credential,
      refiner,
      onDeviceAsr: null,
      requestedAt: this.now(),
      connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
      refinerTargetProvider: (providerId, targetOptions) =>
        voiceContext.createRefinerTarget(providerId, targetOptions),
      refineRequestBudget: () => voiceContext.refineRequestBudget(),
      maxSessionMs: () => voiceContext.maxSessionMs(),
      initialDraft: '',
      refinementContext: command.contextBefore
        ? { selectionBefore: command.contextBefore }
        : undefined,
      startAudio: (audioOptions) => startMobileRealtimeAudio({
        sampleRate: audioOptions.sampleRate,
        allowKeyboardBackground: true,
        onChunk: audioOptions.onChunk,
        onError: audioOptions.onError,
        signal: audioOptions.signal,
      }),
      readCurrentDraft: () => draftText,
      onDraftChanged: (nextDraft) => {
        draftText = nextDraft;
      },
      onLiveTranscript: ({ settled, pending }) => {
        if (this.captureGeneration !== generation || this.activeCapture?.commandId !== command.id) return;
        capture.settled = settled;
        capture.pending = pending;
        this.publish(createVoiceKeyboardState({
          armedUntilMs: this.deps.native.getArmedUntilMs() || armedUntilMs,
          phase: 'listening',
          commandId: command.id,
          settled,
          pending,
          level: capture.level,
          targetLanguage: capture.targetLanguage,
          updatedAtMs: this.now(),
        }));
      },
      onAudioLevel: (level) => {
        if (this.captureGeneration !== generation || this.activeCapture?.commandId !== command.id) return;
        capture.level = level;
        this.publish(createVoiceKeyboardState({
          armedUntilMs: this.deps.native.getArmedUntilMs() || armedUntilMs,
          phase: 'listening',
          commandId: command.id,
          settled: capture.settled,
          pending: capture.pending,
          level,
          targetLanguage: capture.targetLanguage,
          updatedAtMs: this.now(),
        }));
      },
      onReadyForEndCue: () => {
        this.releaseCaptureToKeepAlive(capture);
      },
      onTimelineEvent: (event) => {
        if (event.type === 'submitted') {
          capture.rawSubmittedText = event.text;
        }
      },
      onError: (message) => {
        if (this.captureGeneration !== generation || this.activeCapture?.commandId !== command.id) return;
        this.activeCapture = null;
        void capture.session.cancel().catch(() => undefined).finally(() => {
          if (this.captureGeneration === generation && !this.activeCapture && !this.pendingFinalization) {
            this.deps.native.setAudioCaptureActive(false);
          }
        });
        this.publishError(command.id, message);
      },
    });

    capture.session = session;
    this.activeCapture = capture;

    this.publish(createVoiceKeyboardState({
      armedUntilMs,
      phase: 'listening',
      commandId: command.id,
      targetLanguage: command.targetLanguage,
      updatedAtMs: this.now(),
    }));

    try {
      await session.start();
    } catch (error) {
      if (this.captureGeneration !== generation) return;
      if (this.activeCapture?.commandId === command.id) {
        this.activeCapture = null;
      }
      await session.cancel().catch(() => undefined);
      if (this.captureGeneration !== generation) return;
      this.deps.native.setAudioCaptureActive(false);
      this.publishError(command.id, error instanceof Error ? error.message : String(error));
    }
  }

  private async stopCapture(command: VoiceKeyboardCommand): Promise<void> {
    const active = this.activeCapture;
    if (!active || active.commandId !== command.id) {
      this.publishIdle();
      return;
    }
    const generation = active.generation;
    this.activeCapture = null;
    this.pendingFinalization = {
      commandId: command.id,
      generation,
      session: active.session,
    };
    const deliveryChanged = command.deliveryMode !== active.initialDeliveryMode
      || command.targetLanguage !== active.initialTargetLanguage;
    active.deliveryMode = command.deliveryMode;
    active.targetLanguage = command.targetLanguage;
    active.refiner.setDelivery(command.deliveryMode, command.targetLanguage);

    this.publish(createVoiceKeyboardState({
      armedUntilMs: this.deps.native.getArmedUntilMs(),
      phase: command.deliveryMode === 'translate' ? 'translating' : 'refining',
      commandId: command.id,
      settled: active.settled,
      pending: active.pending,
      targetLanguage: command.targetLanguage,
      updatedAtMs: this.now(),
    }));

    try {
      let finalText: string;
      if (deliveryChanged) {
        const stoppedDraft = (await active.session.stop({ refinementDeadlineMs: 0 })).trim();
        if (this.captureGeneration !== generation) return;
        this.releaseCaptureToKeepAlive(active);
        const rawSource = (active.rawSubmittedText || stoppedDraft).trim();
        if (rawSource) {
          finalText = await this.refineModeSwitchWithFallback(active.refiner, rawSource, command.id);
          if (this.captureGeneration !== generation) return;
        } else {
          finalText = '';
        }
      } else {
        finalText = (await active.session.stop()).trim();
        if (this.captureGeneration !== generation) return;
      }
      if (this.pendingFinalization?.generation === generation) {
        this.pendingFinalization = null;
      }
      const renewedUntil = this.releaseCaptureToKeepAlive(active);
      if (!finalText) {
        this.publish(createVoiceKeyboardState({
          armedUntilMs: renewedUntil,
          phase: 'idle',
          commandId: command.id,
          updatedAtMs: this.now(),
        }));
        return;
      }
      this.publish(createVoiceKeyboardState({
        armedUntilMs: renewedUntil,
        phase: 'committed',
        commandId: command.id,
        finalText,
        finalMode: command.deliveryMode,
        targetLanguage: command.targetLanguage,
        updatedAtMs: this.now(),
      }));
    } catch (error) {
      if (this.captureGeneration !== generation) return;
      if (this.pendingFinalization?.generation === generation) {
        this.pendingFinalization = null;
      }
      this.releaseCaptureToKeepAlive(active);
      this.publishError(command.id, error instanceof Error ? error.message : String(error));
    }
  }

  private releaseCaptureToKeepAlive(capture: ActiveCapture): number {
    if (this.captureGeneration !== capture.generation) {
      return this.deps.native.getArmedUntilMs();
    }
    if (capture.captureReleased) {
      return this.deps.native.getArmedUntilMs();
    }
    capture.captureReleased = true;
    const renewedUntil = this.deps.native.armBackgroundAudio(this.armDurationSeconds);
    this.deps.native.setAudioCaptureActive(false);
    return renewedUntil;
  }

  private async refineModeSwitchWithFallback(
    refiner: SwitchableVoiceKeyboardRefiner,
    rawSource: string,
    commandId: string,
  ): Promise<string> {
    const deadlineMs = this.refinementIdleTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await new Promise<Awaited<ReturnType<SwitchableVoiceKeyboardRefiner['refine']>> | null>(
        (resolve, reject) => {
          let settled = false;
          const finish = (value: Awaited<ReturnType<SwitchableVoiceKeyboardRefiner['refine']>> | null) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(value);
          };
          const armTimer = () => {
            if (timer) clearTimeout(timer);
            if (deadlineMs > 0) {
              timer = setTimeout(() => finish(null), deadlineMs);
            }
          };
          armTimer();
          refiner.refine({
            text: rawSource,
            runId: commandId,
            segmentIds: [commandId],
            onPartial: () => armTimer(),
          }).then(
            (res) => finish(res),
            (err) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              reject(err);
            },
          );
        },
      );
      if (!result) return rawSource;
      return (
        result.accepted ? (result.refinedText ?? result.basedOnText) : result.basedOnText
      ).trim() || rawSource;
    } catch {
      return rawSource;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async cancelCapture(commandId: string): Promise<void> {
    const active = this.activeCapture;
    const pending = this.pendingFinalization;
    const starting = this.pendingStart;
    const cancelActive = Boolean(active && (!commandId || active.commandId === commandId));
    const cancelPending = Boolean(pending && (!commandId || pending.commandId === commandId));
    const cancelStarting = Boolean(starting && (!commandId || starting.commandId === commandId));
    if (cancelActive || cancelPending || cancelStarting) {
      this.captureGeneration += 1;
      if (cancelActive && active) {
        this.activeCapture = null;
      }
      if (cancelPending && pending) {
        this.pendingFinalization = null;
      }
      if (cancelStarting && starting) {
        this.pendingStart = null;
      }
      if (cancelActive && active) {
        await active.session.cancel().catch(() => undefined);
      }
      if (cancelPending && pending && pending.session !== active?.session) {
        await pending.session.cancel().catch(() => undefined);
      }
    }
    if (!this.activeCapture && !this.pendingFinalization && !this.pendingStart) {
      this.deps.native.setAudioCaptureActive(false);
    }
    this.publishIdle();
  }

  private async translateText(command: VoiceKeyboardCommand): Promise<void> {
    if (!this.deps.isAuthenticated()) {
      this.publishError(command.id, 'Please sign in to Cindy first.');
      return;
    }
    const sourceText = command.textToTranslate?.trim() ?? '';
    if (!sourceText) {
      this.publishError(command.id, 'No text to translate.');
      return;
    }

    const armedUntilMs = this.deps.native.armBackgroundAudio(this.armDurationSeconds);
    this.publish(createVoiceKeyboardState({
      armedUntilMs,
      phase: 'translating',
      commandId: command.id,
      settled: sourceText,
      targetLanguage: command.targetLanguage,
      updatedAtMs: this.now(),
    }));

    try {
      const credential = createMobileCindyVoiceCredential(VOICE_KEYBOARD_HOST_DEVICE_ID);
      const voiceContext = this.createVoiceContext(credential.settings?.language);
      await voiceContext.createAsrConnection(credential.asr.provider);
      const refiner = new SwitchableVoiceKeyboardRefiner(
        {
          client: new MobileLiteLlmTextModelClient({
            requestTargetProvider: (requestOptions) =>
              voiceContext.createRefinerTarget(CINDY_MANAGED_REFINER_PROVIDER, requestOptions),
          }),
          model: CINDY_MANAGED_REFINER_PROVIDER,
          promptCacheScope: `voice-keyboard:${VOICE_KEYBOARD_HOST_DEVICE_ID}`,
          contextProvider: () => buildMobileVoiceRefinementContext(credential, {
            dictionaryEntries: readCachedMobileVoiceDictionary(credential.hostDeviceId),
          }),
        },
        'translate',
        command.targetLanguage,
      );
      const result = await refiner.refine({
        text: sourceText,
        runId: command.id,
        segmentIds: [command.id],
      });
      const finalText = (
        result.accepted ? (result.refinedText ?? result.basedOnText) : result.basedOnText
      ).trim() || sourceText;
      this.publish(createVoiceKeyboardState({
        armedUntilMs: this.deps.native.getArmedUntilMs() || armedUntilMs,
        phase: 'committed',
        commandId: command.id,
        finalText,
        finalMode: 'translate',
        targetLanguage: command.targetLanguage,
        updatedAtMs: this.now(),
      }));
    } catch (error) {
      this.publishError(command.id, error instanceof Error ? error.message : String(error));
    }
  }

  private createVoiceContext(language: string | undefined): MobileCindyVoiceRunContext {
    if (this.deps.createVoiceContext) return this.deps.createVoiceContext(language);
    return new MobileCindyVoiceRunContext(
      this.deps.getAccessToken,
      this.deps.refreshAccessToken,
      this.deps.apiFetch,
      language,
      CINDY_MANAGED_REFINER_PROVIDER,
    );
  }

  private publishError(commandId: string, message: string): void {
    this.publish(createVoiceKeyboardState({
      armedUntilMs: this.deps.native.getArmedUntilMs(),
      phase: 'error',
      commandId,
      errorMessage: message,
      updatedAtMs: this.now(),
    }));
  }

  private publish(state: VoiceKeyboardState): void {
    this.deps.native.publishState(JSON.stringify(state));
  }
}
