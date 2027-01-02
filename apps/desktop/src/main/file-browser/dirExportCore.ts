import { randomUUID } from 'node:crypto';
import { createWriteStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { MigrationFile, MigrationFileRef } from '@cindy/device-link';

import { packDirectory } from './dir-archive.js';
import { sendParts } from '../task-migration/transferParts.js';

export const DIR_EXPORT_JOB_LINGER_MS = 10 * 60 * 1000;
export const DIR_EXPORT_ABANDON_MS = 2 * 60 * 1000;

export interface DirExportStatus {
  state: 'packing' | 'sending' | 'done' | 'error';
  packed: number;
  sent: number;
  total: number;
  skipped: number;
  parts: MigrationFileRef[];
  file?: MigrationFile;
  message?: string;
}

export interface DirExportScopeOptions {
  ownerScope?: string;
  isCurrent?: () => boolean;
}

export interface DirExportCaller {
  controller?: string;
  ownerScope?: string;
}

export interface DirExportJob extends DirExportStatus {
  controller: string;
  ownerScope: string;
  isCurrent: () => boolean;
  polledAt: number;
  abort: AbortController;
  settled?: Promise<void>;
}

export interface DirExportDeps {
  tempRoot(): string;
  sendPart(
    controller: string,
    file: string,
    onProgress: (bytes: number) => void,
    signal: AbortSignal,
    assertCurrent?: () => void,
  ): Promise<MigrationFileRef & { ossKey?: string }>;
  removeRemote(key: string): void;
  maxPartBytes: number;
  onInvalidated?(listener: () => void): () => void;
  warn?(message: string, meta: Record<string, unknown>, err: unknown): void;
}

const jobs = new Map<string, DirExportJob>();

function finish(id: string, job: DirExportJob, patch: Partial<DirExportStatus>): void {
  Object.assign(job, patch);
  const timer = setTimeout(() => jobs.delete(id), DIR_EXPORT_JOB_LINGER_MS);
  timer.unref?.();
}

export function startDirExport(
  dir: string,
  controller: string,
  deps: DirExportDeps,
  options: DirExportScopeOptions = {},
): string {
  const id = `dir_${randomUUID()}`;
  const isCurrent = options.isCurrent ?? (() => true);
  const job: DirExportJob = {
    controller,
    ownerScope: options.ownerScope ?? '',
    isCurrent,
    state: 'packing',
    packed: 0,
    sent: 0,
    total: 0,
    skipped: 0,
    parts: [],
    polledAt: Date.now(),
    abort: new AbortController(),
  };
  jobs.set(id, job);
  const watchdog = setInterval(() => {
    if (Date.now() - job.polledAt > DIR_EXPORT_ABANDON_MS || !job.isCurrent()) {
      job.abort.abort();
    }
  }, DIR_EXPORT_ABANDON_MS / 4);
  watchdog.unref?.();
  const stopInvalidated = deps.onInvalidated?.(() => {
    if (!job.isCurrent()) job.abort.abort();
  });
  job.settled = runDirExport(job, dir, controller, deps)
    .then((file) => finish(id, job, { state: 'done', file }))
    .catch((err) => {
      deps.warn?.('dir export failed', { id, aborted: job.abort.signal.aborted }, err);
      const message = err instanceof Error ? err.message || err.name : String(err);
      finish(id, job, { state: 'error', message });
    })
    .finally(() => {
      clearInterval(watchdog);
      stopInvalidated?.();
    });
  return id;
}

export function getDirExportStatus(
  id: string,
  caller?: DirExportCaller,
): DirExportStatus | null {
  const job = jobs.get(id);
  if (!job) return null;
  if (!job.isCurrent()) {
    job.abort.abort();
    return null;
  }
  if (caller?.controller !== undefined && job.controller !== caller.controller) return null;
  if (caller?.ownerScope !== undefined && job.ownerScope !== caller.ownerScope) return null;
  job.polledAt = Date.now();
  const { state, packed, sent, total, skipped, parts, file, message } = job;
  return { state, packed, sent, total, skipped, parts: [...parts], file, message };
}

async function runDirExport(
  job: DirExportJob,
  dir: string,
  controller: string,
  deps: DirExportDeps,
): Promise<MigrationFile> {
  const signal = job.abort.signal;
  const assertCurrent = (): void => {
    if (!job.isCurrent()) {
      job.abort.abort();
      throw new Error('DEVICE_LINK_SCOPE_CHANGED');
    }
  };
  assertCurrent();
  const temp = await fsp.mkdtemp(path.join(deps.tempRoot(), 'cindy-dir-export-'));
  const uploaded: string[] = [];
  try {
    assertCurrent();
    const archive = path.join(temp, 'archive.tar');
    const count = new Transform({
      transform(chunk: Buffer, _enc, done) {
        try {
          assertCurrent();
          job.packed += chunk.length;
          done(null, chunk);
        } catch (err) {
          done(err as Error);
        }
      },
    });
    await pipeline(
      packDirectory(dir, () => job.skipped++),
      count,
      createWriteStream(archive, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    assertCurrent();
    job.total = (await fsp.stat(archive)).size;
    job.state = 'sending';
    const space = await fsp.statfs(temp);
    const partBytes = Math.floor(Math.min(deps.maxPartBytes, (space.bavail * space.bsize) / 4));
    let completed = 0;
    const file = await sendParts(
      archive,
      partBytes,
      async (part) => {
        assertCurrent();
        const ref = await deps.sendPart(
          controller,
          part,
          (bytes) => {
            if (!job.isCurrent()) {
              job.abort.abort();
              return;
            }
            job.sent = completed + bytes;
          },
          signal,
          assertCurrent,
        );
        if (ref.ossKey) uploaded.push(ref.ossKey);
        assertCurrent();
        const done = { ref: ref.ref, size: ref.size, sha256: ref.sha256 };
        job.parts.push(done);
        completed += ref.size;
        job.sent = completed;
        return done;
      },
      signal,
    );
    assertCurrent();
    uploaded.length = 0;
    return file;
  } finally {
    if (job.isCurrent()) {
      for (const key of uploaded) deps.removeRemote(key);
    }
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const __dirExportCoreTesting = { jobs, ABANDON_MS: DIR_EXPORT_ABANDON_MS };
