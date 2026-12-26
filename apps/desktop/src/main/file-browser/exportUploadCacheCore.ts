import { randomUUID } from 'node:crypto';

export interface ReusableUploadRecord {
  key: string;
  size: number;
  mimeType: string;
  uploadedAt: number;
}

export const REUSABLE_UPLOAD_TTL_MS = 10 * 60 * 1000;
export const REUSABLE_UPLOAD_MAX_ENTRIES = 64;

export interface ExportUploadCoordinator<TJob> {
  findInFlight(dedupKey: string): string | undefined;
  trackInFlight(dedupKey: string, transferId: string): void;
  clearInFlight(dedupKey: string, transferId: string): void;
  lookupReusable(reuseKey: string, now?: number): ReusableUploadRecord | null;
  rememberReusable(reuseKey: string, record: ReusableUploadRecord): void;
  evictReusable(reuseKey: string): void;
  syncOwner(ownerScope: string): void;
  clear(): void;
  attachJob?(transferId: string, job: TJob): void;
}

export function createExportUploadCoordinator<TJob = unknown>(
  ttlMs = REUSABLE_UPLOAD_TTL_MS,
  maxEntries = REUSABLE_UPLOAD_MAX_ENTRIES,
): ExportUploadCoordinator<TJob> {
  let activeOwner = '';
  const inFlightIds = new Map<string, string>();
  const reusableCache = new Map<string, ReusableUploadRecord>();

  const clear = (): void => {
    inFlightIds.clear();
    reusableCache.clear();
  };

  return {
    syncOwner(ownerScope: string): void {
      if (activeOwner && activeOwner !== ownerScope) {
        clear();
      }
      activeOwner = ownerScope;
    },
    findInFlight(dedupKey: string): string | undefined {
      return inFlightIds.get(dedupKey);
    },
    trackInFlight(dedupKey: string, transferId: string): void {
      inFlightIds.set(dedupKey, transferId);
    },
    clearInFlight(dedupKey: string, transferId: string): void {
      if (inFlightIds.get(dedupKey) === transferId) {
        inFlightIds.delete(dedupKey);
      }
    },
    lookupReusable(reuseKey: string, now = Date.now()): ReusableUploadRecord | null {
      const hit = reusableCache.get(reuseKey);
      if (!hit) return null;
      if (now - hit.uploadedAt >= ttlMs) {
        reusableCache.delete(reuseKey);
        return null;
      }
      reusableCache.delete(reuseKey);
      reusableCache.set(reuseKey, hit);
      return hit;
    },
    rememberReusable(reuseKey: string, record: ReusableUploadRecord): void {
      reusableCache.delete(reuseKey);
      reusableCache.set(reuseKey, record);
      while (reusableCache.size > maxEntries) {
        const oldest = reusableCache.keys().next().value;
        if (oldest === undefined) break;
        reusableCache.delete(oldest);
      }
    },
    evictReusable(reuseKey: string): void {
      reusableCache.delete(reuseKey);
    },
    clear,
  };
}

export interface ExportJobState {
  state: 'uploading' | 'done' | 'error';
  key?: string;
  message?: string;
  size: number;
  uploaded: number;
  mimeType?: string;
  subscribers?: Set<string>;
  abort?: () => void;
}

export interface ExportUploadJobDeps {
  ownerScope: string;
  dedupKey: string;
  reuseKey: string;
  realAbs: string;
  initialSize: number;
  mtimeMs: number;
  maxBytes?: number;
  videoCompat?: 'mp4';
  reusable?: boolean;
  skipCache?: boolean;
  jobs: Map<string, ExportJobState>;
  setTerminal: (transferId: string, job: ExportJobState) => void;
  resolveCompat: (absPath: string, signal: AbortSignal) => Promise<{ absPath: string; size: number; mimeType: 'video/mp4' } | null>;
  upload: (
    absPath: string,
    opts: { maxBytes?: number; contentType?: string; extHint?: string; signal: AbortSignal; assertCurrent?: () => void; onProgress: (uploadedBytes: number) => void },
  ) => Promise<{ key: string; size: number; contentType: string }>;
  assertCurrent?: () => void;
  onError?: (transferId: string, err: unknown) => void;
}

export function startCoordinatedExportJob(
  coordinator: ExportUploadCoordinator<ExportJobState>,
  deps: ExportUploadJobDeps,
): { ok: true; transferId: string; subscriptionId?: string; size: number; mtimeMs: number } {
  coordinator.syncOwner(deps.ownerScope);
  const subscriptionId = randomUUID();
  const reusable = deps.reusable === true;
  if (deps.skipCache === true) coordinator.evictReusable(deps.reuseKey);
  if (reusable && deps.skipCache !== true) {
    const cached = coordinator.lookupReusable(deps.reuseKey);
    if (cached) {
      const transferId = `exp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      deps.setTerminal(transferId, {
        state: 'done',
        key: cached.key,
        size: cached.size,
        uploaded: cached.size,
        mimeType: cached.mimeType,
      });
      return { ok: true, transferId, size: cached.size, mtimeMs: deps.mtimeMs };
    }
    const existingId = coordinator.findInFlight(deps.dedupKey);
    if (existingId) {
      const existing = deps.jobs.get(existingId);
      if (existing && existing.state === 'uploading') {
        existing.subscribers?.add(subscriptionId);
        return { ok: true, transferId: existingId, subscriptionId, size: existing.size, mtimeMs: deps.mtimeMs };
      }
      coordinator.clearInFlight(deps.dedupKey, existingId);
    }
  }
  const transferId = `exp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const controller = new AbortController();
  const { signal } = controller;
  const job: ExportJobState = {
    state: 'uploading',
    size: deps.initialSize,
    uploaded: 0,
    subscribers: new Set([subscriptionId]),
    abort: () => {
      if (reusable) coordinator.clearInFlight(deps.dedupKey, transferId);
      controller.abort();
    },
  };
  deps.jobs.set(transferId, job);
  if (reusable) coordinator.trackInFlight(deps.dedupKey, transferId);
  void (async () => {
    deps.assertCurrent?.();
    let uploadPath = deps.realAbs;
    let contentType: string | undefined;
    let extHint: string | undefined;
    let effectiveMaxBytes = deps.maxBytes;
    if (deps.videoCompat === 'mp4') {
      const compat = await deps.resolveCompat(deps.realAbs, signal).catch(() => null);
      signal.throwIfAborted();
      deps.assertCurrent?.();
      if (compat) {
        uploadPath = compat.absPath;
        contentType = compat.mimeType;
        extHint = '.mp4';
        job.size = compat.size;
        job.mimeType = compat.mimeType;
        if (effectiveMaxBytes !== undefined) {
          effectiveMaxBytes = Math.max(effectiveMaxBytes, compat.size);
        }
      }
    }
    const up = await deps.upload(uploadPath, {
      ...(effectiveMaxBytes !== undefined ? { maxBytes: effectiveMaxBytes } : {}),
      ...(contentType ? { contentType } : {}),
      ...(extHint ? { extHint } : {}),
      signal,
      ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
      onProgress: (uploadedBytes) => {
        const current = deps.jobs.get(transferId);
        if (current && current.state === 'uploading') current.uploaded = uploadedBytes;
      },
    });
    deps.assertCurrent?.();
    if (reusable) {
      coordinator.clearInFlight(deps.dedupKey, transferId);
      coordinator.rememberReusable(deps.reuseKey, {
        key: up.key,
        size: up.size,
        mimeType: up.contentType,
        uploadedAt: Date.now(),
      });
    }
    deps.setTerminal(transferId, {
      state: 'done',
      key: up.key,
      size: up.size,
      uploaded: up.size,
      mimeType: up.contentType,
    });
  })().catch((err) => {
    if (reusable) coordinator.clearInFlight(deps.dedupKey, transferId);
    if (!signal.aborted) deps.onError?.(transferId, err);
    const message = err instanceof Error ? err.message || err.name : String(err);
    deps.setTerminal(transferId, {
      state: 'error',
      message,
      size: job.size,
      uploaded: 0,
    });
  });
  return { ok: true, transferId, subscriptionId, size: job.size, mtimeMs: deps.mtimeMs };
}

export function cancelCoordinatedExportJob(
  jobs: Map<string, ExportJobState>,
  transferId: string,
  subscriptionId: string,
): void {
  const job = jobs.get(transferId);
  if (!job?.subscribers) return;
  if (job.subscribers.delete(subscriptionId) && job.subscribers.size === 0) job.abort?.();
}

export function createSingleFlightMap<T>() {
  const active = new Map<string, Promise<T>>();
  return {
    run(key: string, work: () => Promise<T>): Promise<T> {
      const existing = active.get(key);
      if (existing) return existing;
      const promise = work().finally(() => {
        if (active.get(key) === promise) active.delete(key);
      });
      active.set(key, promise);
      return promise;
    },
    size(): number {
      return active.size;
    },
    clear(): void {
      active.clear();
    },
  };
}
