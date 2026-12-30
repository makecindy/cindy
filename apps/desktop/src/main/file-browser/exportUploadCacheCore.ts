import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { statEntry } from '@cindy/file-browser-core';
import { isSameOrInside } from '../git-snapshot/pathContainment.js';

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
  resolveCompat: (absPath: string) => Promise<{ absPath: string; size: number; mimeType: 'video/mp4' } | null>;
  upload: (
    absPath: string,
    opts: { maxBytes?: number; contentType?: string; extHint?: string; assertCurrent?: () => void; onProgress: (uploadedBytes: number) => void },
  ) => Promise<{ key: string; size: number; contentType: string }>;
  assertCurrent?: () => void;
  onError?: (transferId: string, err: unknown) => void;
}

export function startCoordinatedExportJob(
  coordinator: ExportUploadCoordinator<ExportJobState>,
  deps: ExportUploadJobDeps,
): { ok: true; transferId: string; size: number; mtimeMs: number } {
  coordinator.syncOwner(deps.ownerScope);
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
        return { ok: true, transferId: existingId, size: existing.size, mtimeMs: deps.mtimeMs };
      }
      coordinator.clearInFlight(deps.dedupKey, existingId);
    }
  }
  const transferId = `exp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const job: ExportJobState = { state: 'uploading', size: deps.initialSize, uploaded: 0 };
  deps.jobs.set(transferId, job);
  if (reusable) coordinator.trackInFlight(deps.dedupKey, transferId);
  void (async () => {
    deps.assertCurrent?.();
    let uploadPath = deps.realAbs;
    let contentType: string | undefined;
    let extHint: string | undefined;
    let effectiveMaxBytes = deps.maxBytes;
    if (deps.videoCompat === 'mp4') {
      const compat = await deps.resolveCompat(deps.realAbs).catch(() => null);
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
    deps.onError?.(transferId, err);
    const message = err instanceof Error ? err.message || err.name : String(err);
    deps.setTerminal(transferId, {
      state: 'error',
      message,
      size: job.size,
      uploaded: 0,
    });
  });
  return { ok: true, transferId, size: job.size, mtimeMs: deps.mtimeMs };
}

export const EXPORT_JOB_LINGER_MS = 10 * 60 * 1000;

export interface FileExportRequest {
  relPath?: string;
  maxBytes?: number;
  videoCompat?: string;
  reusable?: boolean;
  skipCache?: boolean;
}

export interface FileExportScope extends Pick<ExportUploadJobDeps, 'ownerScope' | 'resolveCompat' | 'upload'> {
  readonly dedupScope: readonly string[];
  assertCurrent(): void;
}

export function createFileExports<TScope extends FileExportScope>(onError: (transferId: string, err: unknown) => void) {
  const jobs = new Map<string, ExportJobState>();
  const scopes = new Map<string, TScope>();
  const coordinator = createExportUploadCoordinator<ExportJobState>();
  const setTerminal = (transferId: string, job: ExportJobState): void => {
    jobs.set(transferId, job);
    const timer = setTimeout(() => { jobs.delete(transferId); scopes.delete(transferId); }, EXPORT_JOB_LINGER_MS);
    timer.unref?.();
  };
  const bad = (message: string) => ({ ok: false as const, message });

  return {
    async start(workdir: string, args: FileExportRequest, scopeOf: () => TScope) {
      try {
        const scope = scopeOf();
        scope.assertCurrent();
        const st = await statEntry(workdir, args.relPath ?? '');
        if (args.maxBytes !== undefined && st.size > args.maxBytes) {
          return bad('REMOTE_FILE_TOO_LARGE');
        }
        const realAbs = await realpath(path.join(workdir, st.relPath));
        const realRoot = await realpath(workdir);
        if (!isSameOrInside(realRoot, realAbs)) {
          return bad(`path escapes workdir: ${st.relPath}`);
        }
        scope.assertCurrent();
        const videoCompat = args.videoCompat === 'mp4' ? 'mp4' : undefined;
        const dedupKey = JSON.stringify([
          scope.ownerScope, ...scope.dedupScope, realAbs, st.size, st.mtimeMs, args.maxBytes ?? null, videoCompat ?? null,
        ]);
        const started = startCoordinatedExportJob(coordinator, {
          ownerScope: scope.ownerScope,
          dedupKey,
          reuseKey: `${dedupKey}:reusable`,
          realAbs,
          initialSize: st.size,
          mtimeMs: st.mtimeMs,
          maxBytes: args.maxBytes,
          videoCompat,
          reusable: args.reusable === true,
          skipCache: args.skipCache === true,
          jobs,
          setTerminal,
          assertCurrent: scope.assertCurrent,
          resolveCompat: scope.resolveCompat,
          upload: scope.upload,
          onError,
        });
        if (!scopes.has(started.transferId)) scopes.set(started.transferId, scope);
        return started;
      } catch (err) {
        return bad(String(err));
      }
    },
    status(transferId: string | undefined, readable: (scope: TScope) => boolean = () => true) {
      const job = jobs.get(transferId ?? '');
      const scope = scopes.get(transferId ?? '');
      if (!job || !scope || !readable(scope)) return bad(`unknown transfer: ${transferId ?? '<none>'}`);
      return {
        ok: true as const,
        state: job.state,
        key: job.key,
        message: job.message,
        size: job.size,
        uploaded: job.uploaded,
        ...(job.mimeType ? { mimeType: job.mimeType } : {}),
      };
    },
  };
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
