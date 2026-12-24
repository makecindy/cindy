import { BufferedAsrProvider } from './BufferedAsrProvider';
import type { AsrEvent, AsrProvider, AudioTrace } from './types';

export type HybridAsrTranscriptSource = 'local' | 'cloud';

type TranscriptEvent = Extract<AsrEvent, { type: 'partial' | 'stable' }>;
type FlushResult = 'ok' | 'timeout' | 'error';

export type HybridAsrFallbackReason =
  | 'cloud_start_failed'
  | 'cloud_error'
  | 'cloud_disconnected'
  | 'cloud_flush_timeout'
  | 'cloud_still_connecting'
  | 'cloud_incomplete_after_flush'
  | 'cloud_empty_after_flush';

export type HybridAsrStatus = {
  activeSource: HybridAsrTranscriptSource;
  cloudReady: boolean;
  cloudFailed: boolean;
  localReady: boolean;
  localFailed: boolean;
  deferredPreviewCount: number;
  fallbackReason?: HybridAsrFallbackReason;
};

export type HybridAsrProviderOptions = {
  cloud: AsrProvider;
  local: AsrProvider;
  cloudFlushBudgetMs?: number;
  localFlushBudgetMs?: number;
  preferLocalFinalOnSlowStart?: boolean;
  onStatusChanged?: (status: HybridAsrStatus) => void;
  onCloudTranscriptObserved?: (text: string) => void;
};

const DEFAULT_CLOUD_FLUSH_BUDGET_MS = 4_000;
const DEFAULT_LOCAL_FLUSH_BUDGET_MS = 1_200;
const DEFAULT_CLOUD_RECOVER_TIMEOUT_MS = 3_000;
const CLOUD_RECOVER_WINDOW_MS = 60_000;

export class HybridAsrProvider implements AsrProvider {
  private readonly cloud: BufferedAsrProvider;
  private readonly local: BufferedAsrProvider;
  private readonly rawCloud: AsrProvider;
  private readonly rawLocal: AsrProvider;
  private cloudFlushBudgetMs: number;
  private readonly localFlushBudgetMs: number;
  private readonly preferLocalFinalOnSlowStart: boolean;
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
  private previewSource: HybridAsrTranscriptSource | null = null;
  private deferredPreviewCount = 0;
  private fallbackActivated = false;
  private fallbackReason: HybridAsrFallbackReason | undefined;
  private cloudLatest: TranscriptEvent | null = null;
  private localLatest: TranscriptEvent | null = null;
  private lastEmittedStable = '';
  private cloudStartPromise: Promise<void> | null = null;
  private localStartPromise: Promise<void> | null = null;
  private interrupted = false;
  private delegatedRecovery = false;
  private lastCloudRecoverAt = Number.NEGATIVE_INFINITY;
  private cloudRecovering: Promise<boolean> | null = null;
  private cloudTranscriptObservedForRun = false;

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
    this.preferLocalFinalOnSlowStart = options.preferLocalFinalOnSlowStart ?? false;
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
      deferredPreviewCount: this.deferredPreviewCount,
      ...(this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
    };
  }

  get activeProviderKind() {
    return this.cloud.activeProviderKind;
  }

  get retryCount(): number {
    return this.cloud.retryCount;
  }

  interrupt(): void {
    this.interrupted = true;
    this.cloud.interrupt();
    this.local.interrupt();
    if (!this.cloudReady || this.cloudRecovering || this.delegatedRecovery) this.cloudFailed = true;
    if (!this.localReady) this.localFailed = true;
  }

  finalizeInterruption(): void {
    if (this.stopped || !this.interrupted || this.localFailed) return;
    const local = submissionCandidate(this.localLatest);
    const cloud = submissionCandidate(this.cloudLatest);
    if (local?.type === 'stable' && (!cloud?.text.trim() || cloudBehindLocal(cloud, local))) {
      this.emitFinal(local.text.trim());
    }
  }

  get recover(): (() => Promise<void>) | undefined {
    if (this.interrupted || this.cloudRecovering || this.fallbackActivated || typeof this.cloud.recover !== 'function') return undefined;
    return () => this.recoverCloudLane();
  }

  get rotateSession(): (() => Promise<void>) | undefined {
    if (this.cloudFailed || this.fallbackActivated || typeof this.cloud.rotateSession !== 'function') return undefined;
    return () => this.cloud.rotateSession!();
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.listeners.push(callback);
  }

  async start(): Promise<void> {
    this.runToken += 1;
    const token = this.runToken;
    this.stopped = false;
    this.interrupted = false;
    this.delegatedRecovery = false;
    this.cloudReady = false;
    this.cloudFailed = false;
    this.cloudError = null;
    this.localReady = false;
    this.localFailed = false;
    this.localError = null;
    this.previewSource = null;
    this.deferredPreviewCount = 0;
    this.fallbackActivated = false;
    this.fallbackReason = undefined;
    this.cloudLatest = null;
    this.localLatest = null;
    this.lastEmittedStable = '';
    this.lastCloudRecoverAt = Number.NEGATIVE_INFINITY;
    this.cloudRecovering = null;
    this.cloudTranscriptObservedForRun = false;

    let cloudSettled = false;
    let localSettled = false;

    const cloudPromise = this.cloud.start().then(() => {
      if (token !== this.runToken || this.interrupted) return;
      cloudSettled = true;
      this.cloudReady = true;
      this.emitStatus();
    }, (error: unknown) => {
      if (token !== this.runToken || this.interrupted) return;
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
      if (token !== this.runToken || this.interrupted) return;
      localSettled = true;
      this.localReady = true;
      if (this.cloudFailed) {
        this.activateLocalFallback('cloud_start_failed');
      } else {
        this.emitStatus();
      }
    }, (error: unknown) => {
      if (token !== this.runToken || this.interrupted) return;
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
    const priorCloud = this.cloudLatest;
    const priorLocal = this.localLatest;
    const localFlush = !this.localFailed
      ? this.flushLaneBounded(this.localStartPromise, () => this.local.flushAudio(), this.localFlushBudgetMs)
      : Promise.resolve<FlushResult>('error');
    const cloudOutcome = await this.flushCloud(token, localFlush, priorLocal);
    if (token !== this.runToken || this.stopped) return;

    const cloudMayBeBehind = this.cloudLatest?.type === 'partial' || this.cloudLatest === priorCloud;
    const localMayCatchUp = this.preferLocalFinalOnSlowStart && this.cloudLatest?.type === 'partial'
      && (!this.localLatest || isTranscriptPrefix(this.localLatest, this.cloudLatest));
    if (this.cloudFailed || cloudOutcome !== 'ok' || !this.cloudLatest || localMayCatchUp
      || (cloudMayBeBehind && cloudBehindLocal(this.cloudLatest, this.localLatest))) {
      await localFlush;
      if (token !== this.runToken || this.stopped) return;
    }
    const localConfirmedAtStop = this.localLatest !== priorLocal && this.localLatest?.type === 'stable';

    const cloudCandidate = submissionCandidate(this.cloudLatest);
    const localCandidate = submissionCandidate(this.localLatest);
    const cloudText = cloudCandidate?.text.trim();
    const localText = !this.localFailed && localCandidate?.text.trim();
    const incompleteCloud = localText && localCandidate?.type === 'stable'
      && (cloudCandidate?.type === 'partial' || (this.cloudLatest === priorCloud && localConfirmedAtStop))
      && cloudBehindLocal(cloudCandidate, localCandidate);
    if (cloudText && (
      (!this.cloudFailed && cloudOutcome === 'ok' && !incompleteCloud)
      || !localText || (localCandidate?.type === 'partial' && cloudCandidate?.type === 'stable'
        && isTranscriptPrefix(localCandidate, cloudCandidate))
    )) {
      this.previewSource = 'cloud';
      this.fallbackActivated = false;
      this.emitStatus();
      this.observeCloudTranscriptOnce(cloudText);
      this.emitFinal(cloudText);
      return;
    }

    if (localText) {
      const reason: HybridAsrFallbackReason = this.cloudFailed
        ? (this.fallbackReason ?? 'cloud_error')
        : cloudOutcome === 'pending' ? 'cloud_still_connecting'
          : cloudOutcome === 'timeout' ? 'cloud_flush_timeout'
            : incompleteCloud ? 'cloud_incomplete_after_flush' : 'cloud_empty_after_flush';
      this.activateLocalFallback(reason);
      this.emitFinal(localText);
      return;
    }

    if (this.cloudFailed && this.cloudError && this.localFailed) throw this.cloudError;
  }

  private async flushCloud(
    token: number,
    localFlush: Promise<FlushResult>,
    priorLocal: TranscriptEvent | null,
  ): Promise<FlushResult | 'pending'> {
    if (this.cloudFailed) return 'error';
    const startedAt = Date.now();
    const remaining = (): number => Math.max(0, this.cloudFlushBudgetMs - (Date.now() - startedAt));
    if (this.preferLocalFinalOnSlowStart && this.localReady && !this.localFailed
      && !this.cloudReady && !this.cloudLatest && !this.cloudRecovering && this.cloudStartPromise
      && this.localFlushBudgetMs < this.cloudFlushBudgetMs) {
      const start = await raceTimeout(this.cloudStartPromise, this.localFlushBudgetMs);
      if (start === 'timed_out' && await localFlush === 'ok' && !this.cloudReady && !this.cloudFailed
        && !this.cloudLatest && !this.localFailed && this.localLatest !== priorLocal
        && this.localLatest?.type === 'stable') return 'pending';
    }
    if (token !== this.runToken || this.stopped || this.cloudFailed) return 'error';
    if (this.cloudRecovering) {
      const recovered = await raceTimeout(this.cloudRecovering.catch(() => false), remaining());
      if (recovered === 'timed_out') return 'timeout';
      if (!recovered || token !== this.runToken || this.stopped || this.cloudFailed) return 'error';
    }
    return this.flushLaneBounded(this.cloudStartPromise, () => this.cloud.flushAudio(), remaining());
  }

  private emitFinal(text: string): void {
    if (this.lastEmittedStable === text) return;
    this.lastEmittedStable = text;
    this.emit({ type: 'stable', text, at: Date.now() });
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
    if (this.previewSource === 'cloud') return 'cloud';
    if (this.localReady && !this.localFailed) return 'local';
    return 'cloud';
  }

  private emitPreview(
    source: HybridAsrTranscriptSource,
    event: TranscriptEvent,
  ): void {
    if (this.previewSource && this.previewSource !== source) {
      const previous = this.previewSource === 'cloud' ? this.cloudLatest : this.localLatest;
      if (previous && transcriptContent(event.text).length < transcriptContent(previous.text).length) {
        this.deferredPreviewCount += 1;
        return;
      }
    }
    if (this.previewSource !== source) {
      this.previewSource = source;
      if (source === 'cloud') this.emitStatus();
    }
    this.lastEmittedStable = event.type === 'stable' ? event.text.trim() : '';
    this.emit(event);
  }

  private handleLocalEvent(event: AsrEvent, token: number): void {
    if (token !== this.runToken || this.stopped) return;
    switch (event.type) {
      case 'connected':
        this.localReady = true;
        this.emitStatus();
        break;
      case 'partial':
      case 'stable':
        if (!event.text.trim()) return;
        this.localLatest = event;
        if (this.fallbackActivated || this.cloudFailed) {
          this.emitPreview('local', event);
        } else if (this.previewSource !== 'cloud') {
          this.emitPreview('local', { ...event, type: 'partial' });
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
        if (this.cloudFailed && !this.localLatest) {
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
        this.cloudFailed = false;
        this.cloudError = null;
        this.emitStatus();
        this.emit(event);
        break;
      case 'partial':
      case 'stable':
        if (this.fallbackActivated || !event.text.trim()) return;
        this.cloudLatest = event;
        this.emitPreview('cloud', event);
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
    if (this.interrupted || this.cloudRecovering || this.delegatedRecovery) return;

    if (!this.localReady || this.localFailed) {
      this.cloudError = event.type === 'error'
        ? new Error(event.message)
        : new Error('Cloud speech recognition disconnected.');
      if (typeof this.cloud.recover !== 'function') {
        this.cloudFailed = true;
      }
      this.emitStatus();
      this.emit(event);
      return;
    }

    const now = performance.now();
    if (
      !this.fallbackActivated
      && now - this.lastCloudRecoverAt >= CLOUD_RECOVER_WINDOW_MS
      && typeof this.cloud.recover === 'function'
    ) {
      this.lastCloudRecoverAt = now;
      const recoverPromise = raceTimeout(
        this.cloud.recover().then(() => true, () => false),
        DEFAULT_CLOUD_RECOVER_TIMEOUT_MS,
      ).then((outcome) => outcome === true);
      this.cloudRecovering = recoverPromise;
      void recoverPromise.then((recovered) => {
        if (token !== this.runToken || this.stopped || this.interrupted) return;
        this.cloudRecovering = null;
        if (recovered) {
          this.cloudFailed = false;
          this.cloudError = null;
          this.cloudReady = true;
          this.emitStatus();
          return;
        }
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

  private async recoverCloudLane(): Promise<void> {
    if (typeof this.cloud.recover !== 'function') return;
    const token = this.runToken;
    this.delegatedRecovery = true;
    try {
      await this.cloud.recover();
      if (token !== this.runToken || this.interrupted) return;
      this.cloudFailed = false;
      this.cloudError = null;
      this.cloudReady = true;
      this.emitStatus();
    } catch (error) {
      if (token !== this.runToken || this.interrupted) return;
      this.cloudFailed = true;
      this.cloudError = toError(error);
      this.emitStatus();
      throw error;
    } finally {
      if (token === this.runToken) this.delegatedRecovery = false;
    }
  }

  private observeCloudTranscriptOnce(text: string): void {
    if (this.cloudTranscriptObservedForRun) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    this.cloudTranscriptObservedForRun = true;
    this.onCloudTranscriptObserved?.(trimmed);
  }

  private activateLocalFallback(reason: HybridAsrFallbackReason): void {
    const alreadyActive = this.fallbackActivated;
    this.fallbackActivated = true;
    this.fallbackReason ??= reason;
    this.emitStatus();
    if (!alreadyActive && this.localLatest) {
      this.emitPreview('local', { ...this.localLatest, type: 'partial', at: Date.now() });
    }
  }

  private async flushLaneBounded(
    startPromise: Promise<void> | null,
    flush: () => Promise<void>,
    budgetMs: number,
  ): Promise<FlushResult> {
    if (budgetMs <= 0) return 'timeout';
    const token = this.runToken;
    let expired = false;
    const work = (async () => {
      if (startPromise) await startPromise;
      if (expired || token !== this.runToken || this.stopped) return 'error' as const;
      await flush();
      return 'ok' as const;
    })().catch(() => 'error' as const);
    const result = await raceTimeout(work, budgetMs);
    expired = result === 'timed_out';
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

function submissionCandidate(event: TranscriptEvent | null): TranscriptEvent | null {
  return event?.type === 'partial' && event.submissionText !== undefined
    ? { ...event, text: event.submissionText }
    : event;
}

function transcriptContent(text: string): string {
  return text.replace(/[\s\p{P}]/gu, '');
}

function cloudBehindLocal(cloud: TranscriptEvent | null, local: TranscriptEvent | null): boolean {
  return cloud?.type === 'partial' ? isTranscriptPrefixOrEqual(cloud, local) : isTranscriptPrefix(cloud, local);
}

function isTranscriptPrefixOrEqual(shorter: TranscriptEvent | null, longer: TranscriptEvent | null): boolean {
  if (!shorter || !longer) return false;
  const prefix = transcriptContent(shorter.text);
  return prefix.length > 0 && transcriptContent(longer.text).startsWith(prefix);
}

function isTranscriptPrefix(shorter: TranscriptEvent | null, longer: TranscriptEvent | null): boolean {
  if (!shorter || !longer) return false;
  const prefix = transcriptContent(shorter.text);
  const confirmed = transcriptContent(longer.text);
  return prefix.length > 0 && prefix.length < confirmed.length && confirmed.startsWith(prefix);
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
