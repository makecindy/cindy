import type { GithubPrRefresh } from './github.js';

export type GithubPrSignal = 'attached' | 'status' | 'activity' | 'review' | 'state';
export type GithubPrEventSource = (url: string, onSignal: (signal: GithubPrSignal) => void) => () => void;

const MAX_WATCHED_PRS = 10;
const START_DELAY_MS = 30_000;
const COALESCE_MS = 1_000;

export interface GithubPrEventWatchDeps {
  source: GithubPrEventSource;
  notify(urls: readonly string[], isCurrent: () => boolean, refresh: GithubPrRefresh): Promise<void>;
  onNotified(): void;
  onNotifyFailed(error: unknown): void;
}

function refreshFor(url: string, signals: ReadonlySet<GithubPrSignal>): GithubPrRefresh {
  const direct = signals.has('activity') || signals.has('review') || signals.has('state');
  const reconcile = !direct && signals.has('attached');
  return {
    reason: reconcile ? 'reconnect' : 'event',
    notify: direct || reconcile ? [url] : [],
    ...(signals.has('review') ? { reviews: [url] } : {}),
    ...(signals.has('state') ? { closed: [url] } : {}),
  };
}

function watchPr(url: string, deps: GithubPrEventWatchDeps, isFollowed: () => boolean): () => void {
  let closed = false;
  let notifying = false;
  let stopSource: (() => void) | undefined;
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
  let pending = new Set<GithubPrSignal>();

  const arm = () => {
    if (closed || notifying || coalesceTimer || pending.size === 0) return;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = undefined;
      void flush();
    }, COALESCE_MS);
  };
  const flush = async () => {
    const signals = pending;
    pending = new Set();
    notifying = true;
    try {
      await deps.notify([url], isFollowed, refreshFor(url, signals));
      deps.onNotified();
    } catch (error) {
      if (!closed) deps.onNotifyFailed(error);
    } finally {
      notifying = false;
      arm();
    }
  };
  const startTimer = setTimeout(() => {
    stopSource = deps.source(url, (signal) => {
      if (closed) return;
      pending.add(signal);
      arm();
    });
  }, START_DELAY_MS);

  return () => {
    closed = true;
    clearTimeout(startTimer);
    clearTimeout(coalesceTimer);
    stopSource?.();
  };
}

export class GithubPrEventWatch {
  private readonly watched = new Map<string, () => void>();
  private followed = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: GithubPrEventWatchDeps) {}

  sync(followed: readonly string[], isCovered: (url: string) => boolean): void {
    if (this.stopped) return;
    this.followed = new Set(followed.map((url) => url.toLowerCase()));
    const wanted = new Map(followed.filter((url) => !isCovered(url)).map((url) => [url.toLowerCase(), url]));
    for (const [key, close] of this.watched) {
      if (wanted.has(key)) continue;
      this.watched.delete(key);
      close();
    }
    for (const [key, url] of wanted) {
      if (this.watched.size >= MAX_WATCHED_PRS) return;
      if (!this.watched.has(key)) this.watched.set(key, watchPr(url, this.deps, () => this.followed.has(key)));
    }
  }

  stop(): void {
    this.stopped = true;
    this.followed.clear();
    for (const close of this.watched.values()) close();
    this.watched.clear();
  }
}
