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
import { classifyMobileVoiceFailure, logMobileVoice } from '@/session/mobileVoiceDiagnostics';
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
  ensureMicrophonePermission?: () => Promise<boolean>;
  armDurationSeconds?: number;
  refinementIdleTimeoutMs?: number;
  maxStartCommandAgeMs?: number;
  now?: () => number;
}

const DEFAULT_MODE_SWITCH_REFINE_IDLE_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_START_COMMAND_AGE_MS = 5_000;
const PUBLISH_FAILURE_LOG_THROTTLE_MS = 5_000;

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
  draftText: string;
  rawSubmittedText: string;
  settled: string;
  pending: string;
  level: number;
}

type CaptureLifecycle =
  | { kind: 'idle' }
  | { kind: 'starting'; commandId: string; generation: number }
  | { kind: 'listening'; capture: ActiveCapture }
  | { kind: 'finalizing'; capture: ActiveCapture };

export class VoiceKeyboardRunner {
  private lifecycle: CaptureLifecycle = { kind: 'idle' };
  private pendingTeardown: Promise<void> | null = null;
  private lastTerminalState: VoiceKeyboardState | null = null;
  private undeliveredTerminalState: VoiceKeyboardState | null = null;
  private lastPublishFailureLogAtMs = -Infinity;
  private inFlightArm: Promise<number> | null = null;
  private armGeneration = 0;
  private captureGeneration = 0;
  private lastHandledCommandKey: string | null = null;
  private readonly armDurationSeconds: number;
  private readonly refinementIdleTimeoutMs: number;
  private readonly maxStartCommandAgeMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: VoiceKeyboardRunnerDeps) {
    this.armDurationSeconds = deps.armDurationSeconds ?? VOICE_KEYBOARD_DEFAULT_ARM_SECONDS;
    this.refinementIdleTimeoutMs = deps.refinementIdleTimeoutMs ?? DEFAULT_MODE_SWITCH_REFINE_IDLE_TIMEOUT_MS;
    this.maxStartCommandAgeMs = deps.maxStartCommandAgeMs ?? DEFAULT_MAX_START_COMMAND_AGE_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  async arm(): Promise<number> {
    if (this.inFlightArm) {
      return this.inFlightArm;
    }
    const armRequestId = ++this.armGeneration;
    const armPromise = (async (): Promise<number> => {
      if (this.deps.ensureMicrophonePermission) {
        let granted = false;
        try {
          granted = await this.deps.ensureMicrophonePermission();
        } catch (error) {
          logMobileVoice('warn', 'voice_keyboard_arm_permission_failed', {
            stage: 'arm',
            code: classifyMobileVoiceFailure(error),
          });
          granted = false;
        }
        if (this.armGeneration !== armRequestId) {
          return 0;
        }
        if (!granted) {
          this.deps.native.disarmBackgroundAudio();
          this.publish(createVoiceKeyboardState({
            armedUntilMs: 0,
            phase: 'idle',
            updatedAtMs: this.now(),
          }));
          logMobileVoice('warn', 'voice_keyboard_arm_permission_denied', {
            stage: 'arm',
            code: 'permission',
          });
          return 0;
        }
      }
      const armedUntilMs = this.deps.native.armBackgroundAudio(this.armDurationSeconds);
      this.publish(createVoiceKeyboardState({
        armedUntilMs,
        phase: 'idle',
        updatedAtMs: this.now(),
      }));
      return armedUntilMs;
    })().finally(() => {
      if (this.inFlightArm === armPromise) {
        this.inFlightArm = null;
      }
    });
    this.inFlightArm = armPromise;
    return armPromise;
  }

  async disarm(): Promise<void> {
    const disarmArmGeneration = ++this.armGeneration;
    this.inFlightArm = null;
    this.lastTerminalState = null;
    this.undeliveredTerminalState = null;
    const cancelledCommandId = this.lifecycle.kind === 'idle'
      ? ''
      : this.lifecycle.kind === 'starting'
        ? this.lifecycle.commandId
        : this.lifecycle.capture.commandId;
    const session = this.sessionFromLifecycle(this.lifecycle);
    const disarmCaptureGeneration = ++this.captureGeneration;
    this.lifecycle = { kind: 'idle' };
    this.deps.native.disarmBackgroundAudio();
    if (session) {
      await this.runTeardown(session);
    } else if (this.pendingTeardown) {
      await this.pendingTeardown;
    }
    if (this.captureGeneration === disarmCaptureGeneration && this.lifecycle.kind === 'idle') {
      this.deps.native.setAudioCaptureActive(false);
    }
    if (
      this.armGeneration === disarmArmGeneration
      && this.captureGeneration === disarmCaptureGeneration
      && this.lifecycle.kind === 'idle'
    ) {
      this.publish(createVoiceKeyboardState({
        armedUntilMs: 0,
        phase: 'idle',
        commandId: cancelledCommandId,
        updatedAtMs: this.now(),
      }));
    }
  }

  async handleLeaseExpired(): Promise<void> {
    if (this.deps.native.getArmedUntilMs() > this.now()) {
      return;
    }
    if (
      this.lifecycle.kind === 'starting'
      || this.lifecycle.kind === 'listening'
      || (this.lifecycle.kind === 'finalizing' && !this.lifecycle.capture.captureReleased)
    ) {
      await this.cancelCapture('');
      return;
    }
    if (this.lifecycle.kind === 'idle') {
      this.publishIdle();
    }
  }

  publishIdle(commandId = ''): void {
    this.publish(createVoiceKeyboardState({
      armedUntilMs: this.deps.native.getArmedUntilMs(),
      phase: 'idle',
      commandId,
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
    this.armGeneration += 1;
    this.inFlightArm = null;
    this.captureGeneration += 1;
    const session = this.sessionFromLifecycle(this.lifecycle);
    this.lifecycle = { kind: 'idle' };
    this.lastTerminalState = null;
    this.undeliveredTerminalState = null;
    if (session) {
      await this.runTeardown(session);
    } else if (this.pendingTeardown) {
      await this.pendingTeardown;
    }
    this.deps.native.setAudioCaptureActive(false);
  }

  private sessionFromLifecycle(lifecycle: CaptureLifecycle): MobileVoiceControllerSession | null {
    if (lifecycle.kind === 'listening' || lifecycle.kind === 'finalizing') {
      return lifecycle.capture.session;
    }
    return null;
  }

  private runTeardown(session: MobileVoiceControllerSession, onSettled?: () => void): Promise<void> {
    const teardown = session.cancel().catch(() => undefined).finally(() => {
      if (this.pendingTeardown === teardown) {
        this.pendingTeardown = null;
      }
      onSettled?.();
    });
    this.pendingTeardown = teardown;
    return teardown;
  }

  private readSalvagedTranscript(capture: ActiveCapture): string {
    return (
      capture.session.currentDraft().trim()
      || capture.draftText.trim()
      || capture.rawSubmittedText.trim()
      || capture.settled.trim()
    );
  }

  private publishFailureOrSalvage(
    capture: ActiveCapture,
    salvaged: string,
    message: string,
    armedUntilMs?: number,
  ): void {
    if (salvaged) {
      this.publish(createVoiceKeyboardState({
        armedUntilMs: armedUntilMs ?? this.deps.native.getArmedUntilMs(),
        phase: 'committed',
        commandId: capture.commandId,
        finalText: salvaged,
        finalMode: capture.deliveryMode,
        targetLanguage: capture.targetLanguage,
        errorMessage: message,
        updatedAtMs: this.now(),
      }));
      return;
    }
    this.publishError(capture.commandId, message);
  }

  private publishCurrentStatus(): void {
    const armedUntilMs = this.deps.native.getArmedUntilMs();
    if (this.lifecycle.kind === 'listening') {
      const { capture } = this.lifecycle;
      this.publish(createVoiceKeyboardState({
        armedUntilMs,
        phase: 'listening',
        commandId: capture.commandId,
        settled: capture.settled,
        pending: capture.pending,
        level: capture.level,
        targetLanguage: capture.targetLanguage,
        updatedAtMs: this.now(),
      }));
      return;
    }
    if (this.lifecycle.kind === 'finalizing') {
      const { capture } = this.lifecycle;
      this.publish(createVoiceKeyboardState({
        armedUntilMs,
        phase: capture.deliveryMode === 'translate' ? 'translating' : 'refining',
        commandId: capture.commandId,
        settled: capture.settled,
        pending: capture.pending,
        targetLanguage: capture.targetLanguage,
        updatedAtMs: this.now(),
      }));
      return;
    }
    if (this.undeliveredTerminalState) {
      this.publish({
        ...this.undeliveredTerminalState,
        armedUntilMs: armedUntilMs || this.undeliveredTerminalState.armedUntilMs,
        updatedAtMs: this.now(),
      });
      return;
    }
    this.publish(createVoiceKeyboardState({
      armedUntilMs,
      phase: 'idle',
      updatedAtMs: this.now(),
    }));
  }

  private isExpiredQueuedCommand(command: VoiceKeyboardCommand): boolean {
    if (!Number.isFinite(command.sentAtMs)) return true;
    return this.now() - command.sentAtMs > this.maxStartCommandAgeMs;
  }

  private async startCapture(command: VoiceKeyboardCommand): Promise<void> {
    if (this.isExpiredQueuedCommand(command)) {
      logMobileVoice('warn', 'voice_keyboard_stale_start_rejected', {
        stage: 'start',
        code: 'command_expired',
        ageMs: Number.isFinite(command.sentAtMs) ? Math.round(this.now() - command.sentAtMs) : -1,
      });
      if (this.lifecycle.kind === 'idle') {
        this.publishIdle(command.id);
      }
      return;
    }
    if (!this.deps.isAuthenticated()) {
      this.publishError(command.id, 'Please sign in to Cindy first.');
      return;
    }
    const generation = ++this.captureGeneration;
    const previousSession = this.sessionFromLifecycle(this.lifecycle);
    const priorTeardown = this.pendingTeardown;
    if (this.lastTerminalState?.commandId !== command.id) {
      this.lastTerminalState = null;
      this.undeliveredTerminalState = null;
    }
    this.lifecycle = { kind: 'starting', commandId: command.id, generation };

    const cleanupTasks: Promise<void>[] = [];
    if (priorTeardown) cleanupTasks.push(priorTeardown);
    if (previousSession) cleanupTasks.push(this.runTeardown(previousSession));
    if (cleanupTasks.length > 0) {
      await Promise.all(cleanupTasks);
    }
    if (this.lifecycle.kind !== 'starting' || this.lifecycle.generation !== generation || this.captureGeneration !== generation) {
      return;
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
      draftText: '',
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
      readCurrentDraft: () => capture.draftText,
      onDraftChanged: (nextDraft) => {
        capture.draftText = nextDraft;
      },
      onLiveTranscript: ({ settled, pending }) => {
        if (
          this.captureGeneration !== generation
          || this.lifecycle.kind !== 'listening'
          || this.lifecycle.capture !== capture
        ) {
          return;
        }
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
        if (
          this.captureGeneration !== generation
          || this.lifecycle.kind !== 'listening'
          || this.lifecycle.capture !== capture
        ) {
          return;
        }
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
        if (
          this.captureGeneration !== generation
          || this.lifecycle.kind !== 'listening'
          || this.lifecycle.capture !== capture
        ) {
          return;
        }
        const salvaged = this.readSalvagedTranscript(capture);
        const settledGeneration = ++this.captureGeneration;
        this.lifecycle = { kind: 'idle' };
        void this.runTeardown(capture.session, () => {
          if (this.captureGeneration === settledGeneration && this.lifecycle.kind === 'idle') {
            this.deps.native.setAudioCaptureActive(false);
          }
        });
        this.publishFailureOrSalvage(capture, salvaged, message);
      },
    });

    capture.session = session;
    this.lifecycle = { kind: 'listening', capture };

    const listeningPublished = this.publish(createVoiceKeyboardState({
      armedUntilMs,
      phase: 'listening',
      commandId: command.id,
      targetLanguage: command.targetLanguage,
      updatedAtMs: this.now(),
    }));
    if (!listeningPublished) {
      this.captureGeneration += 1;
      this.lifecycle = { kind: 'idle' };
      this.deps.native.setAudioCaptureActive(false);
      return;
    }

    try {
      await session.start();
    } catch (error) {
      if (
        this.captureGeneration !== generation
        || this.lifecycle.kind !== 'listening'
        || this.lifecycle.capture !== capture
      ) {
        return;
      }
      const salvaged = this.readSalvagedTranscript(capture);
      const settledGeneration = ++this.captureGeneration;
      this.lifecycle = { kind: 'idle' };
      await this.runTeardown(session);
      if (this.captureGeneration !== settledGeneration || this.lifecycle.kind !== 'idle') return;
      this.deps.native.setAudioCaptureActive(false);
      this.publishFailureOrSalvage(
        capture,
        salvaged,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async stopCapture(command: VoiceKeyboardCommand): Promise<void> {
    if (this.lifecycle.kind === 'starting') {
      if (this.lifecycle.commandId !== command.id) return;
      this.captureGeneration += 1;
      this.lifecycle = { kind: 'idle' };
      this.deps.native.setAudioCaptureActive(false);
      this.publishIdle(command.id);
      return;
    }
    if (this.lifecycle.kind === 'finalizing') {
      return;
    }
    if (this.lifecycle.kind === 'idle') {
      if (this.lastTerminalState && this.lastTerminalState.commandId === command.id) {
        this.publish({
          ...this.lastTerminalState,
          armedUntilMs: this.deps.native.getArmedUntilMs() || this.lastTerminalState.armedUntilMs,
          updatedAtMs: this.now(),
        });
        return;
      }
      this.publishIdle(command.id);
      return;
    }
    const active = this.lifecycle.capture;
    if (active.commandId !== command.id) {
      return;
    }
    const generation = active.generation;
    this.lifecycle = { kind: 'finalizing', capture: active };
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
        if (
          this.captureGeneration !== generation
          || this.lifecycle.kind !== 'finalizing'
          || this.lifecycle.capture !== active
        ) {
          return;
        }
        this.releaseCaptureToKeepAlive(active);
        const rawSource = (active.rawSubmittedText || stoppedDraft).trim();
        if (rawSource) {
          finalText = await this.refineModeSwitchWithFallback(
            active.refiner,
            rawSource,
            command.id,
            command.deliveryMode,
            command.targetLanguage,
          );
          if (
            this.captureGeneration !== generation
            || this.lifecycle.kind !== 'finalizing'
            || this.lifecycle.capture !== active
          ) {
            return;
          }
        } else {
          finalText = '';
        }
      } else {
        finalText = (await active.session.stop()).trim();
        if (
          this.captureGeneration !== generation
          || this.lifecycle.kind !== 'finalizing'
          || this.lifecycle.capture !== active
        ) {
          return;
        }
      }
      const renewedUntil = this.releaseCaptureToKeepAlive(active);
      this.lifecycle = { kind: 'idle' };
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
      if (
        this.captureGeneration !== generation
        || this.lifecycle.kind !== 'finalizing'
        || this.lifecycle.capture !== active
      ) {
        return;
      }
      const salvaged = this.readSalvagedTranscript(active);
      const renewedUntil = this.releaseCaptureToKeepAlive(active);
      this.lifecycle = { kind: 'idle' };
      this.publishFailureOrSalvage(
        active,
        salvaged,
        error instanceof Error ? error.message : String(error),
        renewedUntil,
      );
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
    this.deps.native.setAudioCaptureActive(false);
    return this.deps.native.armBackgroundAudio(this.armDurationSeconds);
  }

  private async refineModeSwitchWithFallback(
    refiner: SwitchableVoiceKeyboardRefiner,
    rawSource: string,
    commandId: string,
    deliveryMode: VoiceKeyboardDeliveryMode,
    targetLanguage: VoiceKeyboardTargetLanguage,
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
      if (!result) {
        logMobileVoice('warn', 'voice_keyboard_mode_switch_refine_fallback', {
          stage: 'mode_switch_refine',
          code: 'refine_idle_timeout',
          deliveryMode,
          targetLanguage,
        });
        return rawSource;
      }
      return (
        result.accepted ? (result.refinedText ?? result.basedOnText) : result.basedOnText
      ).trim() || rawSource;
    } catch (error) {
      logMobileVoice('warn', 'voice_keyboard_mode_switch_refine_fallback', {
        stage: 'mode_switch_refine',
        code: classifyMobileVoiceFailure(error),
        deliveryMode,
        targetLanguage,
      });
      return rawSource;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async cancelCapture(commandId: string): Promise<void> {
    if (!commandId || this.lastTerminalState?.commandId === commandId) {
      this.lastTerminalState = null;
      this.undeliveredTerminalState = null;
    }
    if (this.lifecycle.kind === 'idle') {
      this.deps.native.setAudioCaptureActive(false);
      this.publishIdle(commandId);
      return;
    }
    const currentCommandId = this.lifecycle.kind === 'starting'
      ? this.lifecycle.commandId
      : this.lifecycle.capture.commandId;
    if (commandId && currentCommandId !== commandId) {
      return;
    }
    const session = this.sessionFromLifecycle(this.lifecycle);
    const cancelledGeneration = ++this.captureGeneration;
    this.lifecycle = { kind: 'idle' };
    if (session) {
      await this.runTeardown(session);
    }
    if (this.captureGeneration === cancelledGeneration && this.lifecycle.kind === 'idle') {
      this.deps.native.setAudioCaptureActive(false);
      this.publishIdle(currentCommandId);
    }
  }

  private async translateText(command: VoiceKeyboardCommand): Promise<void> {
    if (this.isExpiredQueuedCommand(command)) {
      logMobileVoice('warn', 'voice_keyboard_stale_translate_rejected', {
        stage: 'translate_text',
        code: 'command_expired',
        ageMs: Number.isFinite(command.sentAtMs) ? Math.round(this.now() - command.sentAtMs) : -1,
      });
      return;
    }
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

  private publish(state: VoiceKeyboardState): boolean {
    const isTerminal = (state.phase === 'committed' || state.phase === 'error') && Boolean(state.commandId);
    if (isTerminal) {
      this.lastTerminalState = state;
    }
    const delivered = this.deps.native.publishState(JSON.stringify(state));
    if (!delivered) {
      if (isTerminal) {
        this.undeliveredTerminalState = state;
      }
      const nowMs = this.now();
      if (nowMs - this.lastPublishFailureLogAtMs >= PUBLISH_FAILURE_LOG_THROTTLE_MS) {
        this.lastPublishFailureLogAtMs = nowMs;
        logMobileVoice('warn', 'voice_keyboard_state_publish_failed', {
          stage: state.phase,
          code: 'publish_state_failed',
        });
      }
    } else if (isTerminal && this.undeliveredTerminalState?.commandId === state.commandId) {
      this.undeliveredTerminalState = null;
    }
    return delivered;
  }
}
