import { BufferedAsrProvider } from './BufferedAsrProvider';
import type { AsrEvent, AsrProvider, AudioTrace } from './types';

export type HybridAsrTranscriptSource = 'local' | 'cloud';

export type HybridAsrFallbackReason =
  | 'cloud_start_failed'
  | 'cloud_error'
  | 'cloud_disconnected'
  | 'cloud_flush_timeout'
  | 'cloud_empty_after_flush';

export type HybridAsrStatus = {
  activeSource: HybridAsrTranscriptSource;
  cloudReady: boolean;
  cloudFailed: boolean;
  localReady: boolean;
  localFailed: boolean;
  fallbackReason?: HybridAsrFallbackReason;
};

export type HybridAsrProviderOptions = {
  cloud: AsrProvider;
  local: AsrProvider;
  cloudFlushBudgetMs?: number;
  localFlushBudgetMs?: number;
  onStatusChanged?: (status: HybridAsrStatus) => void;
  onCloudTranscriptObserved?: (text: string) => void;
};

const DEFAULT_CLOUD_FLUSH_BUDGET_MS = 4_000;
const DEFAULT_LOCAL_FLUSH_BUDGET_MS = 1_200;
const DEFAULT_CLOUD_RECOVER_TIMEOUT_MS = 3_000;

export class HybridAsrProvider implements AsrProvider {
  private readonly cloud: BufferedAsrProvider;
  private readonly local: BufferedAsrProvider;
  private readonly rawCloud: AsrProvider;
  private readonly rawLocal: AsrProvider;
  private cloudFlushBudgetMs: number;
  private readonly localFlushBudgetMs: number;
  private readonly onStatusChanged?: (status: HybridAsrStatus) => void;
  private readonly onCloudTranscriptObserved?: (text: string) => void;
  private readonly listeners: Array<(event: AsrEvent) => void> = [];

  private runToken = 0;
  private stopped = false;
  private cloudReady = false;
  private cloudFailed = false;
  private cloudError: Error | null = null;
  private localReady = false;
  private localFailed = false;
  private localError: Error | null = null;
  private cloudOwned = false;
  private fallbackActivated = false;
  private fallbackReason: HybridAsrFallbackReason | undefined;
  private cloudLatest = '';
  private cloudStable = '';
  private localLatest = '';
  private localStable = '';
  private lastEmittedStable = '';
  private cloudStartPromise: Promise<void> | null = null;
  private localStartPromise: Promise<void> | null = null;
  private cloudRecoverAttempted = false;
  private cloudRecovering: Promise<boolean> | null = null;

  constructor(options: HybridAsrProviderOptions) {
    this.rawCloud = options.cloud;
    this.rawLocal = options.local;
    this.cloud = options.cloud instanceof BufferedAsrProvider
      ? options.cloud
      : new BufferedAsrProvider(options.cloud);
    this.local = options.local instanceof BufferedAsrProvider
      ? options.local
      : new BufferedAsrProvider(options.local);
    this.cloudFlushBudgetMs = options.cloudFlushBudgetMs ?? DEFAULT_CLOUD_FLUSH_BUDGET_MS;
    this.localFlushBudgetMs = options.localFlushBudgetMs ?? DEFAULT_LOCAL_FLUSH_BUDGET_MS;
    this.onStatusChanged = options.onStatusChanged;
    this.onCloudTranscriptObserved = options.onCloudTranscriptObserved;

    this.cloud.onEvent((event) => this.handleCloudEvent(event, this.runToken));
    this.local.onEvent((event) => this.handleLocalEvent(event, this.runToken));
  }

  setFlushBudget(cloudFlushBudgetMs: number): void {
    if (Number.isFinite(cloudFlushBudgetMs) && cloudFlushBudgetMs >= 0) {
      this.cloudFlushBudgetMs = cloudFlushBudgetMs;
    }
  }

  getStatus(): HybridAsrStatus {
    return {
      activeSource: this.activeSource(),
      cloudReady: this.cloudReady,
      cloudFailed: this.cloudFailed,
      localReady: this.localReady,
      localFailed: this.localFailed,
      ...(this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
    };
  }

  get recover(): (() => Promise<void>) | undefined {
    if (this.cloudFailed || typeof this.cloud.recover !== 'function') return undefined;
    return () => this.cloud.recover!();
  }

  get rotateSession(): (() => Promise<void>) | undefined {
    if (this.cloudFailed || typeof this.cloud.rotateSession !== 'function') return undefined;
    return () => this.cloud.rotateSession!();
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.listeners.push(callback);
  }

  async start(): Promise<void> {
    this.runToken += 1;
    const token = this.runToken;
    this.stopped = false;
    this.cloudReady = false;
    this.cloudFailed = false;
    this.cloudError = null;
    this.localReady = false;
    this.localFailed = false;
    this.localError = null;
    this.cloudOwned = false;
    this.fallbackActivated = false;
    this.fallbackReason = undefined;
    this.cloudLatest = '';
    this.cloudStable = '';
    this.localLatest = '';
    this.localStable = '';
    this.lastEmittedStable = '';
    this.cloudRecoverAttempted = false;
    this.cloudRecovering = null;

    let cloudSettled = false;
    let localSettled = false;

    const cloudPromise = this.cloud.start().then(() => {
      if (token !== this.runToken) return;
      cloudSettled = true;
      this.cloudReady = true;
      this.emitStatus();
    }, (error: unknown) => {
      if (token !== this.runToken) return;
      cloudSettled = true;
      this.cloudFailed = true;
      this.cloudError = toError(error);
      if (this.localReady && !this.localFailed) {
        this.activateLocalFallback('cloud_start_failed');
      } else {
        this.emitStatus();
      }
      throw this.cloudError;
    });

    const localPromise = this.local.start().then(() => {
      if (token !== this.runToken) return;
      localSettled = true;
      this.localReady = true;
      if (this.cloudFailed) {
        this.activateLocalFallback('cloud_start_failed');
      } else {
        this.emitStatus();
      }
    }, (error: unknown) => {
      if (token !== this.runToken) return;
      localSettled = true;
      this.localFailed = true;
      this.localError = toError(error);
      this.emitStatus();
      throw this.localError;
    });

    this.cloudStartPromise = cloudPromise.catch(() => undefined);
    this.localStartPromise = localPromise.catch(() => undefined);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishOk = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const maybeFail = (): void => {
        if (settled) return;
        if (cloudSettled && localSettled && this.cloudFailed && this.localFailed) {
          settled = true;
          reject(this.cloudError ?? this.localError ?? new Error('All speech recognition lanes failed to start.'));
        }
      };

      cloudPromise.then(finishOk, maybeFail);
      localPromise.then(finishOk, maybeFail);
    });
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    if (this.stopped) return;
    if (!this.cloudFailed) {
      this.cloud.appendAudio(chunk, trace);
    }
    if (!this.localFailed) {
      this.local.appendAudio(chunk, trace);
    }
  }

  async flushAudio(): Promise<void> {
    if (this.stopped) return;
    const token = this.runToken;

    const localFlush = !this.localFailed
      ? this.flushLaneBounded(this.localStartPromise, () => this.local.flushAudio(), this.localFlushBudgetMs)
      : Promise.resolve<'ok' | 'timeout' | 'error'>('error');

    let cloudOutcome: 'ok' | 'timeout' | 'error' = 'error';
    if (!this.cloudFailed) {
      if (this.cloudRecovering) {
        await raceTimeout(this.cloudRecovering.catch(() => false), this.cloudFlushBudgetMs);
      }
      if (!this.cloudFailed && token === this.runToken && !this.stopped) {
        cloudOutcome = await this.flushLaneBounded(
          this.cloudStartPromise,
          () => this.cloud.flushAudio(),
          this.cloudFlushBudgetMs,
        );
      }
    }

    if (token !== this.runToken || this.stopped) return;

    const cloudText = (this.cloudStable || this.cloudLatest).trim();
    if (!this.cloudFailed && cloudOutcome === 'ok' && cloudText) {
      this.cloudOwned = true;
      this.fallbackActivated = false;
      this.emitStatus();
      if (this.lastEmittedStable !== cloudText) {
        this.lastEmittedStable = cloudText;
        this.emit({ type: 'stable', text: cloudText, at: Date.now() });
      }
      return;
    }

    await localFlush;
    if (token !== this.runToken || this.stopped) return;

    const localText = (this.localStable || this.localLatest).trim();
    if (!this.localFailed && localText) {
      const reason: HybridAsrFallbackReason = this.cloudFailed
        ? (this.fallbackReason ?? 'cloud_error')
        : cloudOutcome === 'timeout'
          ? 'cloud_flush_timeout'
          : 'cloud_empty_after_flush';
      this.activateLocalFallback(reason);
      if (this.lastEmittedStable !== localText) {
        this.lastEmittedStable = localText;
        this.emit({ type: 'stable', text: localText, at: Date.now() });
      }
      return;
    }

    if (cloudText) {
      if (this.lastEmittedStable !== cloudText) {
        this.lastEmittedStable = cloudText;
        this.emit({ type: 'stable', text: cloudText, at: Date.now() });
      }
      return;
    }

    if (this.cloudFailed && this.cloudError && this.localFailed) {
      throw this.cloudError;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.runToken += 1;
    await Promise.all([
      this.cloud.stop().catch(() => undefined),
      this.local.stop().catch(() => undefined),
    ]);
  }

  async dispose(): Promise<void> {
    await this.stop();
    await Promise.all([
      this.rawCloud.dispose?.().catch(() => undefined),
      this.rawLocal.dispose?.().catch(() => undefined),
    ]);
  }

  private activeSource(): HybridAsrTranscriptSource {
    if (this.fallbackActivated) return 'local';
    if (this.cloudOwned && !this.cloudFailed) return 'cloud';
    if (this.localReady && !this.localFailed) return 'local';
    return 'cloud';
  }

  private handleLocalEvent(event: AsrEvent, token: number): void {
    if (token !== this.runToken || this.stopped) return;
    switch (event.type) {
      case 'connected':
        this.localReady = true;
        this.emitStatus();
        break;
      case 'partial':
        this.localLatest = event.text;
        if (!this.cloudOwned || this.fallbackActivated) {
          this.emit({ type: 'partial', text: event.text, at: event.at });
        }
        break;
      case 'stable':
        this.localStable = event.text;
        this.localLatest = event.text;
        if (this.fallbackActivated || this.cloudFailed) {
          this.lastEmittedStable = event.text.trim();
          this.emit({ type: 'stable', text: event.text, at: event.at });
        } else if (!this.cloudOwned) {
          this.emit({ type: 'partial', text: event.text, at: event.at });
        }
        break;
      case 'error':
        this.localFailed = true;
        this.localError = new Error(event.message);
        this.emitStatus();
        if (this.cloudFailed) {
          this.emit(event);
        }
        break;
      case 'disconnected':
        if (this.cloudFailed && !this.localLatest.trim()) {
          this.emit(event);
        }
        break;
    }
  }

  private handleCloudEvent(event: AsrEvent, token: number): void {
    if (token !== this.runToken || this.stopped) return;
    switch (event.type) {
      case 'connected':
        this.cloudReady = true;
        this.emitStatus();
        this.emit(event);
        break;
      case 'partial':
        if (this.fallbackActivated) return;
        this.cloudLatest = event.text;
        if (event.text.trim()) {
          if (!this.cloudOwned) {
            this.cloudOwned = true;
            this.emitStatus();
          }
          this.onCloudTranscriptObserved?.(event.text);
        }
        this.emit(event);
        break;
      case 'stable':
        if (this.fallbackActivated) return;
        this.cloudStable = event.text;
        this.cloudLatest = event.text;
        if (event.text.trim()) {
          if (!this.cloudOwned) {
            this.cloudOwned = true;
            this.emitStatus();
          }
          this.onCloudTranscriptObserved?.(event.text);
          this.lastEmittedStable = event.text.trim();
        }
        this.emit(event);
        break;
      case 'error':
        this.handleCloudTransportIssue('cloud_error', event, token);
        break;
      case 'disconnected':
        this.handleCloudTransportIssue('cloud_disconnected', event, token);
        break;
    }
  }

  private handleCloudTransportIssue(
    reason: 'cloud_error' | 'cloud_disconnected',
    event: AsrEvent,
    token: number,
  ): void {
    if (!this.localReady || this.localFailed) {
      this.cloudFailed = true;
      this.cloudError = event.type === 'error'
        ? new Error(event.message)
        : new Error('Cloud speech recognition disconnected.');
      this.emitStatus();
      this.emit(event);
      return;
    }

    if (!this.cloudRecoverAttempted && typeof this.cloud.recover === 'function') {
      this.cloudRecoverAttempted = true;
      const recoverPromise = raceTimeout(
        this.cloud.recover().then(() => true, () => false),
        DEFAULT_CLOUD_RECOVER_TIMEOUT_MS,
      ).then((outcome) => outcome === true);
      this.cloudRecovering = recoverPromise;
      void recoverPromise.then((recovered) => {
        if (token !== this.runToken || this.stopped) return;
        this.cloudRecovering = null;
        if (recovered) return;
        this.cloudFailed = true;
        this.cloudError = event.type === 'error'
          ? new Error(event.message)
          : new Error('Cloud speech recognition disconnected.');
        this.activateLocalFallback(reason);
      });
      return;
    }

    this.cloudFailed = true;
    this.cloudError = event.type === 'error'
      ? new Error(event.message)
      : new Error('Cloud speech recognition disconnected.');
    this.activateLocalFallback(reason);
  }

  private activateLocalFallback(reason: HybridAsrFallbackReason): void {
    const alreadyActive = this.fallbackActivated;
    this.fallbackActivated = true;
    this.fallbackReason ??= reason;
    this.emitStatus();
    if (!alreadyActive && this.localLatest.trim()) {
      this.emit({ type: 'partial', text: this.localLatest, at: Date.now() });
    }
  }

  private async flushLaneBounded(
    startPromise: Promise<void> | null,
    flush: () => Promise<void>,
    budgetMs: number,
  ): Promise<'ok' | 'timeout' | 'error'> {
    if (budgetMs <= 0) return 'timeout';
    const work = (async () => {
      if (startPromise) await startPromise;
      await flush();
      return 'ok' as const;
    })().catch(() => 'error' as const);
    const result = await raceTimeout(work, budgetMs);
    return result === 'timed_out' ? 'timeout' : result;
  }

  private emit(event: AsrEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private emitStatus(): void {
    this.onStatusChanged?.(this.getStatus());
  }
}

async function raceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | 'timed_out'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
