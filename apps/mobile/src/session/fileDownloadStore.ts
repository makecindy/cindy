export interface FileDownloadRequest {
  deviceId: string;
  url: string;
  name: string;
  size?: number;
}

export type FileDownloadPhase = 'waiting' | 'downloading' | 'paused' | 'failed' | 'ready';

export interface FileDownloadState {
  phase: FileDownloadPhase;
  loaded: number;
  total: number;
}

export interface DownloadedFile {
  uri: string;
  name: string;
  mimeType: string;
  discard(): void;
}

export interface FileDownloadClaim {
  file: DownloadedFile;
  release(handedOff?: boolean): void;
}

export interface FileDownloadStoreDeps {
  download(
    request: FileDownloadRequest,
    signal: AbortSignal,
    onProgress: (loaded: number, total: number) => void,
  ): Promise<DownloadedFile>;
  isPermanent(error: unknown): boolean;
  onActivity?(summary: FileDownloadActivity | null): void;
  now?(): number;
}

export interface FileDownloadActivity {
  names: string[];
  loaded: number;
  total: number;
}

interface Waiter {
  resolve(claim: FileDownloadClaim): void;
  reject(error: Error): void;
}

interface Job {
  key: string;
  request: FileDownloadRequest;
  controller: AbortController | null;
  waiters: Waiter[];
  attemptsWithoutProgress: number;
  tried: boolean;
  estimated: boolean;
  retry: ReturnType<typeof setTimeout> | null;
  unreachable: boolean;
}

export const FILE_DOWNLOAD_CANCELLED = 'FILE_DOWNLOAD_CANCELLED';
const MAX_ATTEMPTS_WITHOUT_PROGRESS = 3;
const RETRY_DELAY_MS = 2_000;
const PROGRESS_NOTIFY_MS = 250;

export const fileDownloadKey = (deviceId: string, url: string) => JSON.stringify([deviceId, url]);

export function createFileDownloadStore(deps: FileDownloadStoreDeps) {
  const now = deps.now ?? Date.now;
  const states = new Map<string, FileDownloadState>();
  const jobs = new Map<string, Job>();
  const cancelledAt = new Map<string, FileDownloadState>();
  const listeners = new Set<() => void>();
  let running: Job | null = null;
  let connected = false;
  let available: (deviceId: string) => boolean = () => true;
  let notifiedAt = 0;

  const summary = (): FileDownloadActivity | null => {
    if (!jobs.size) return null;
    let loaded = 0;
    let total = 0;
    for (const { key, request } of jobs.values()) {
      const state = states.get(key);
      loaded += state?.loaded ?? 0;
      total += state?.total || request.size || 0;
    }
    return { names: [...jobs.values()].map(job => job.request.name), loaded, total };
  };
  const notify = () => {
    notifiedAt = now();
    for (const listener of [...listeners]) listener();
    deps.onActivity?.(summary());
  };
  const reachable = (job: Job) => connected && available(job.request.deviceId);
  const update = (key: string, patch: Partial<FileDownloadState>) => {
    states.set(key, { phase: 'waiting', loaded: 0, total: 0, ...states.get(key), ...patch });
  };

  const claimsFor = (file: DownloadedFile, count: number): FileDownloadClaim[] => {
    let open = count;
    let kept = false;
    return Array.from({ length: count }, () => {
      let released = false;
      return {
        file,
        release(handedOff = false) {
          if (released) return;
          released = true;
          open -= 1;
          kept ||= handedOff;
          if (open === 0 && !kept) file.discard();
        },
      };
    });
  };

  function finish(job: Job, phase: 'ready' | 'failed' | null) {
    if (job.retry) clearTimeout(job.retry);
    job.retry = null;
    jobs.delete(job.key);
    if (phase) update(job.key, { phase });
    else states.delete(job.key);
  }

  async function run(job: Job) {
    const controller = new AbortController();
    running = job;
    job.controller = controller;
    job.tried = true;
    update(job.key, { phase: 'downloading' });
    notify();
    let startedWith = states.get(job.key)!.loaded;
    const live = () => jobs.get(job.key) === job && job.controller === controller;
    try {
      const file = await deps.download(job.request, controller.signal, (loaded, total) => {
        const state = states.get(job.key);
        if (!live() || !state || !(total > 0) || !Number.isFinite(loaded)) return;
        const next = Math.min(total, state.total === total && !job.estimated ? Math.max(state.loaded, loaded) : loaded);
        if (job.estimated) startedWith = Math.min(startedWith, next);
        job.estimated = false;
        if (next === state.loaded && state.total === total) return;
        const step = Math.floor(100 * next / total) !== Math.floor(100 * state.loaded / (state.total || total));
        states.set(job.key, { ...state, loaded: next, total });
        if (step || now() - notifiedAt >= PROGRESS_NOTIFY_MS) notify();
      });
      if (!live()) {
        file.discard();
        return;
      }
      const { total } = states.get(job.key)!;
      finish(job, 'ready');
      update(job.key, { loaded: total });
      const claims = claimsFor(file, job.waiters.length);
      if (!claims.length) file.discard();
      job.waiters.forEach((waiter, index) => waiter.resolve(claims[index]!));
    } catch (error) {
      if (!live()) return;
      const advanced = states.get(job.key)!.loaded > startedWith;
      job.attemptsWithoutProgress = advanced ? 0 : job.attemptsWithoutProgress + 1;
      if (deps.isPermanent(error) || (reachable(job) && job.attemptsWithoutProgress >= MAX_ATTEMPTS_WITHOUT_PROGRESS)) {
        finish(job, 'failed');
        const reason = error instanceof Error ? error : new Error(String(error));
        for (const waiter of job.waiters) waiter.reject(reason);
      } else {
        update(job.key, { phase: 'paused' });
        if (reachable(job)) scheduleRetry(job);
        else job.unreachable = true;
      }
    } finally {
      if (job.controller === controller) job.controller = null;
      if (running === job) running = null;
      notify();
      pump();
    }
  }

  function scheduleRetry(job: Job) {
    job.retry = setTimeout(() => {
      job.retry = null;
      if (jobs.get(job.key) !== job || !reachable(job)) return;
      update(job.key, { phase: 'waiting' });
      notify();
      pump();
    }, RETRY_DELAY_MS);
  }

  function pump() {
    if (running) return;
    for (const job of jobs.values()) {
      if (states.get(job.key)?.phase !== 'waiting' || (!reachable(job) && job.tried)) continue;
      void run(job);
      return;
    }
  }

  function resync(quiet = false) {
    let changed = false;
    for (const job of jobs.values()) {
      const phase = states.get(job.key)?.phase;
      if (reachable(job) && phase === 'paused' && (job.unreachable || !quiet)) {
        if (job.retry) clearTimeout(job.retry);
        job.retry = null;
        job.unreachable = false;
        job.attemptsWithoutProgress = 0;
        update(job.key, { phase: 'waiting' });
        changed = true;
      } else if (!reachable(job) && phase === 'waiting' && job.tried) {
        job.unreachable = true;
        update(job.key, { phase: 'paused' });
        changed = true;
      } else if (!reachable(job) && phase === 'paused') {
        job.unreachable = true;
      }
    }
    if (changed || (!quiet && jobs.size)) notify();
    if (changed || !quiet) pump();
  }

  function cancel(key: string) {
    const job = jobs.get(key);
    if (!job) return;
    cancelledAt.set(key, states.get(key)!);
    finish(job, null);
    job.controller?.abort();
    if (running === job) running = null;
    for (const waiter of job.waiters) waiter.reject(new Error(FILE_DOWNLOAD_CANCELLED));
    notify();
    pump();
  }

  return {
    start(request: FileDownloadRequest): Promise<FileDownloadClaim> {
      const key = fileDownloadKey(request.deviceId, request.url);
      return new Promise((resolve, reject) => {
        let job = jobs.get(key);
        if (!job) {
          const previous = states.get(key) ?? cancelledAt.get(key);
          const loaded = previous && previous.phase !== 'ready' ? previous.loaded : 0;
          const total = previous?.total || request.size || 0;
          cancelledAt.delete(key);
          job = {
            key, request, controller: null, waiters: [], attemptsWithoutProgress: 0, tried: false,
            estimated: loaded > 0, retry: null, unreachable: false,
          };
          jobs.set(key, job);
          states.set(key, { phase: 'waiting', loaded, total });
        }
        job.waiters.push({ resolve, reject });
        notify();
        pump();
      });
    },
    cancel,
    clear() {
      for (const key of [...jobs.keys()]) cancel(key);
      cancelledAt.clear();
      states.clear();
      notify();
    },
    setConnected(value: boolean) {
      if (connected === value) return;
      connected = value;
      resync();
    },
    setAvailability(next: (deviceId: string) => boolean) {
      available = next;
      resync();
    },
    refreshAvailability: () => resync(true),
    getState: (key: string) => states.get(key),
    getActivity: summary,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type FileDownloadStore = ReturnType<typeof createFileDownloadStore>;
