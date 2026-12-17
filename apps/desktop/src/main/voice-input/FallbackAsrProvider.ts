import type { AsrEvent, AsrProvider, AudioTrace } from '@cindy/voice-input-core';

import { createLogger } from '../logger.js';
import {
  markVoiceInputProviderFailure,
  markVoiceInputProviderSuccess,
} from './VoiceInputProviderHealth.js';
import type { VoiceInputProviderKind } from './voiceInputAsrConfig.js';
import { isVoiceInputStartRateLimited } from './voiceInputStartError.js';

const log = createLogger('voice-input:asr-fallback');

const MAX_PENDING_AUDIO_CHUNKS = 1_024;
const DEFAULT_HEDGE_DELAY_MS = 1_500;

export type FallbackAsrCandidate = {
  kind: VoiceInputProviderKind;
  create: () => Promise<AsrProvider>;
  lastResort?: boolean;
};

export type FallbackAsrProviderOptions = {
  hedgeDelayMs?: number | null;
  sharedAccountRateLimit?: boolean;
};

type CandidateAttemptResult = {
  index: number;
  status: 'success' | 'failed' | 'cancelled';
  phase?: 'create' | 'start';
  error?: unknown;
};

type CandidateAttempt = {
  index: number;
  provider: AsrProvider | null;
  started: boolean;
  cancelled: boolean;
  cleanupPromise: Promise<void> | null;
  connectedEvent: AsrEvent | null;
  promise: Promise<CandidateAttemptResult>;
};

export class FallbackAsrProvider implements AsrProvider {
  private readonly candidates: FallbackAsrCandidate[];
  private readonly hedgeDelayMs: number | null;
  private readonly sharedAccountRateLimit: boolean;
  private active: AsrProvider | null = null;
  private activeKind: VoiceInputProviderKind | null = null;
  private readonly eventCallbacks: Array<(event: AsrEvent) => void> = [];
  private readonly pendingAudio: Array<{ chunk: ArrayBuffer; trace?: AudioTrace }> = [];
  private pendingAudioOverflowWarned = false;
  private disposed = false;
  private stopping = false;
  private readonly attempts = new Map<number, CandidateAttempt>();

  recover?: () => Promise<void>;
  rotateSession?: () => Promise<void>;

  constructor(candidates: FallbackAsrCandidate[], options: FallbackAsrProviderOptions = {}) {
    if (candidates.length === 0) {
      throw new Error('FallbackAsrProvider requires at least one ASR provider candidate.');
    }
    this.candidates = candidates;
    this.sharedAccountRateLimit = options.sharedAccountRateLimit ?? false;
    this.hedgeDelayMs = options.hedgeDelayMs === null
      ? null
      : Math.max(0, options.hedgeDelayMs ?? DEFAULT_HEDGE_DELAY_MS);
  }

  get activeProviderKind(): VoiceInputProviderKind | null {
    return this.activeKind;
  }

  get endpointing(): NonNullable<AsrProvider['endpointing']> {
    return this.active?.endpointing ?? 'segment-final';
  }

  async start(): Promise<void> {
    if (this.active) return;
    if (this.disposed) throw new Error('Voice input ASR fallback disposed during start.');
    let lastError: unknown = null;
    const failures: Array<{
      kind: VoiceInputProviderKind;
      phase: 'create' | 'start';
      message: string;
      error: unknown;
    }> = [];
    let nextIndex = 0;
    let nextLaunchAt = Date.now();
    const launch = (index: number): void => {
      const attempt = this.startCandidate(index);
      this.attempts.set(index, attempt);
      nextIndex = Math.max(nextIndex, index + 1);
      nextLaunchAt = this.hedgeDelayMs === null
        ? Number.POSITIVE_INFINITY
        : Date.now() + this.hedgeDelayMs;
    };

    const canHedgeNext = (): boolean => this.hedgeDelayMs !== null
      && nextIndex < this.candidates.length
      && !this.candidates[nextIndex].lastResort;

    launch(nextIndex);
    while (!this.active && !this.disposed) {
      const pending = [...this.attempts.values()];
      const waitMs = canHedgeNext()
        ? Math.max(0, nextLaunchAt - Date.now())
        : null;
      let timerHandle: ReturnType<typeof setTimeout> | undefined;
      const timer = waitMs === null
        ? new Promise<'timer'>(() => undefined)
        : new Promise<'timer'>((resolve) => {
          timerHandle = setTimeout(() => resolve('timer'), waitMs);
        });
      let result: CandidateAttemptResult | 'timer';
      try {
        result = await Promise.race([
          ...pending.map((attempt) => attempt.promise),
          timer,
        ]);
      } finally {
        if (timerHandle !== undefined) clearTimeout(timerHandle);
      }
      if (result === 'timer') {
        if (canHedgeNext() && Date.now() >= nextLaunchAt && !this.active && !this.disposed) {
          launch(nextIndex);
        }
        continue;
      }
      this.attempts.delete(result.index);
      if (result.status === 'failed') {
        if (this.isSharedAccountRateLimit(result.error)) {
          if (this.active) return;
          const localIndex = this.candidates.findIndex(
            (candidate, index) => index >= nextIndex && candidate.lastResort,
          );
          if (localIndex >= 0) {
            for (const attempt of this.attempts.values()) {
              attempt.cancelled = true;
              if (attempt.provider) void this.cleanupAttempt(attempt);
            }
            this.attempts.clear();
            nextIndex = localIndex;
            launch(nextIndex);
            continue;
          }
          void this.dispose();
          log.info('shared voice account rate limit reached; skipping ASR fallback', {
            provider: this.candidates[result.index].kind,
            phase: result.phase ?? 'start',
          });
          throw result.error;
        }
        lastError = result.error;
        const candidate = this.candidates[result.index];
        failures.push(this.handleCandidateFailure(
          candidate.kind,
          result.index,
          result.phase ?? 'start',
          result.error,
        ));
        if (!this.active && !this.disposed && this.attempts.size === 0 && nextIndex < this.candidates.length) {
          launch(nextIndex);
        }
      }
      if (this.active) break;
      if (this.attempts.size === 0 && nextIndex >= this.candidates.length) break;
    }
    if (this.disposed) throw new Error('Voice input ASR fallback disposed during start.');
    if (this.active) return;
    if (failures.length <= 1) {
      throw lastError instanceof Error
        ? lastError
        : new Error('All voice input ASR providers failed to start.');
    }
    const details = failures
      .map((failure) => `[${failure.kind} ${failure.phase}] ${failure.message}`)
      .join('; ');
    throw new AggregateError(
      failures.map((failure) => failure.error),
      `All ${failures.length} voice input ASR providers failed to start: ${details}`,
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const attempt of this.attempts.values()) attempt.cancelled = true;
    const providers = [...this.attempts.values()]
      .filter((attempt) => attempt.provider !== null);
    await Promise.all([
      this.active?.stop(),
      ...providers.map((attempt) => this.cleanupAttempt(attempt)),
    ]);
    this.stopping = false;
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    if (this.active) {
      this.active.appendAudio(chunk, trace);
      return;
    }
    if (this.pendingAudio.length >= MAX_PENDING_AUDIO_CHUNKS) {
      if (!this.pendingAudioOverflowWarned) {
        this.pendingAudioOverflowWarned = true;
        log.warn('pending audio buffer overflow before ASR connect, dropping oldest chunks');
      }
      this.pendingAudio.shift();
    }
    this.pendingAudio.push({ chunk, trace });
  }

  async flushAudio(): Promise<void> {
    if (!this.active) return;
    await this.active.flushAudio();
  }

  private segmentCallback?: (segment: import('@cindy/voice-input-core').AsrSegment) => void;

  onSegment(callback: (segment: import('@cindy/voice-input-core').AsrSegment) => void): void {
    this.segmentCallback = callback;
  }

  commitUtterance(): void { this.active?.commitUtterance?.(); }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.eventCallbacks.push(callback);
  }

  private async recoverActiveProvider(
    provider: AsrProvider,
    kind: VoiceInputProviderKind,
  ): Promise<void> {
    try {
      await provider.recover!();
    } catch (error) {
      if (this.isSharedAccountRateLimit(error)) throw error;
      markVoiceInputProviderFailure(
        'asr',
        kind,
        `recover failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  private isSharedAccountRateLimit(error: unknown): boolean {
    return this.sharedAccountRateLimit && isVoiceInputStartRateLimited(error);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const attempt of this.attempts.values()) attempt.cancelled = true;
    const attempts = [...this.attempts.values()];
    await Promise.all([
      this.active
        ? this.active.dispose?.()
        : undefined,
      ...attempts
        .filter((attempt) => attempt.provider !== null && attempt.provider !== this.active)
        .map((attempt) => this.cleanupAttempt(attempt)),
    ]);
  }

  private startCandidate(index: number): CandidateAttempt {
    const candidate = this.candidates[index];
    const attempt: CandidateAttempt = {
      index,
      provider: null,
      started: false,
      cancelled: false,
      cleanupPromise: null,
      connectedEvent: null,
      promise: Promise.resolve({ index, status: 'cancelled' as const }),
    };
    attempt.promise = (async (): Promise<CandidateAttemptResult> => {
      let provider: AsrProvider;
      try {
        provider = await candidate.create();
      } catch (error) {
        if (attempt.cancelled || this.disposed || this.active) return { index, status: 'cancelled' };
        return {
          index,
          status: 'failed',
          phase: 'create',
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
      attempt.provider = provider;
      if (attempt.cancelled || this.disposed || this.active || this.stopping) {
        await this.cleanupAttempt(attempt);
        return { index, status: 'cancelled' };
      }
      provider.onSegment?.((segment) => {
        if (this.active === provider) this.segmentCallback?.(segment);
      });
      provider.onEvent((event) => {
        if (this.active === provider) {
          for (const callback of this.eventCallbacks) callback(event);
          return;
        }
        if (event.type === 'connected' && !attempt.connectedEvent) {
          attempt.connectedEvent = event;
        }
      });
      try {
        attempt.started = true;
        await provider.start();
      } catch (error) {
        if (attempt.cancelled || this.disposed || this.active) {
          await this.cleanupAttempt(attempt);
          return { index, status: 'cancelled' };
        }
        void this.cleanupAttempt(attempt);
        return {
          index,
          status: 'failed',
          phase: 'start',
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
      if (attempt.cancelled || this.disposed || this.active || this.stopping) {
        await this.cleanupAttempt(attempt);
        return { index, status: 'cancelled' };
      }
      this.active = provider;
      this.activeKind = candidate.kind;
      this.recover = provider.recover
        ? () => this.recoverActiveProvider(provider, candidate.kind)
        : undefined;
      this.rotateSession = provider.rotateSession
        ? () => provider.rotateSession!()
        : undefined;
      markVoiceInputProviderSuccess('asr', candidate.kind);
      if (attempt.connectedEvent) {
        const connected = attempt.connectedEvent;
        attempt.connectedEvent = null;
        for (const callback of this.eventCallbacks) callback(connected);
      }
      if (index > 0) {
        log.info('asr fallback succeeded', {
          provider: candidate.kind,
          attempt: index + 1,
          skipped: this.candidates.slice(0, index).map((skipped) => skipped.kind),
        });
      }
      this.flushPendingAudio(provider);
      for (const other of this.attempts.values()) {
        if (other.index === index) continue;
        other.cancelled = true;
        if (other.provider) {
          void this.cleanupAttempt(other);
        }
        this.attempts.delete(other.index);
      }
      return { index, status: 'success' };
    })();
    return attempt;
  }

  private cleanupAttempt(attempt: CandidateAttempt): Promise<void> {
    if (!attempt.provider) return Promise.resolve();
    if (!attempt.cleanupPromise) {
      attempt.cleanupPromise = this.disposeCandidate(
        attempt.provider,
        this.candidates[attempt.index].kind,
        attempt.started,
      );
    }
    return attempt.cleanupPromise;
  }

  private async disposeCandidate(provider: AsrProvider, kind: VoiceInputProviderKind, started = true): Promise<void> {
    if (started) await provider.stop().catch(() => undefined);
    await provider.dispose?.().catch((disposeError: unknown) => {
      log.debug('failed ASR candidate dispose error ignored', {
        provider: kind,
        error: disposeError instanceof Error ? disposeError.message : String(disposeError),
      });
    });
  }

  private handleCandidateFailure(
    kind: VoiceInputProviderKind,
    index: number,
    phase: 'create' | 'start',
    error: unknown,
  ): { kind: VoiceInputProviderKind; phase: 'create' | 'start'; message: string; error: unknown } {
    const message = error instanceof Error ? error.message : String(error);
    markVoiceInputProviderFailure('asr', kind, `${phase} failed: ${message}`);
    log.warn('asr fallback candidate failed, trying next', {
      provider: kind,
      attempt: index + 1,
      totalCandidates: this.candidates.length,
      phase,
      error: message,
    });
    return { kind, phase, message, error };
  }

  private flushPendingAudio(provider: AsrProvider): void {
    for (const { chunk, trace } of this.pendingAudio) {
      provider.appendAudio(chunk, trace);
    }
    this.pendingAudio.length = 0;
  }
}
