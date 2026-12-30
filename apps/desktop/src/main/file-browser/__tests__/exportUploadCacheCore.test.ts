import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createExportUploadCoordinator,
  createFileExports,
  createSingleFlightMap,
  startCoordinatedExportJob,
  type ExportJobState,
} from '../exportUploadCacheCore.js';

describe('exportUploadCacheCore', () => {
  it('joins an active in-flight upload instead of restarting a duplicate transfer', async () => {
    const coordinator = createExportUploadCoordinator<ExportJobState>();
    const jobs = new Map<string, ExportJobState>();
    let finishUpload!: (value: { key: string; size: number; contentType: string }) => void;
    const upload = vi.fn(
      () =>
        new Promise<{ key: string; size: number; contentType: string }>((resolve) => {
          finishUpload = resolve;
        }),
    );

    const first = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-1',
      dedupKey: 'owner-1:/repo/clip.webm:100:1:mp4:1',
      reuseKey: 'owner-1:/repo/clip.webm:100:1:mp4',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 1,
      reusable: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat: async () => null,
      upload,
    });
    const second = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-1',
      dedupKey: 'owner-1:/repo/clip.webm:100:1:mp4:1',
      reuseKey: 'owner-1:/repo/clip.webm:100:1:mp4',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 1,
      reusable: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat: async () => null,
      upload,
    });

    expect(second.transferId).toBe(first.transferId);
    expect(upload).toHaveBeenCalledTimes(1);

    finishUpload({ key: 'oss/k1', size: 100, contentType: 'video/mp4' });
    await vi.waitFor(() => expect(jobs.get(first.transferId)?.state).toBe('done'));
    expect(jobs.get(first.transferId)).toMatchObject({
      state: 'done',
      key: 'oss/k1',
      mimeType: 'video/mp4',
    });

    const third = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-1',
      dedupKey: 'owner-1:/repo/clip.webm:100:1:mp4:1',
      reuseKey: 'owner-1:/repo/clip.webm:100:1:mp4',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 1,
      reusable: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat: async () => null,
      upload,
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(jobs.get(third.transferId)).toMatchObject({
      state: 'done',
      key: 'oss/k1',
      size: 100,
      mimeType: 'video/mp4',
    });
  });

  it('transcodes compat MP4 before uploading, respects skipCache, and clears cache on owner switch', async () => {
    const coordinator = createExportUploadCoordinator<ExportJobState>();
    const jobs = new Map<string, ExportJobState>();
    const resolveCompat = vi.fn(async () => ({
      absPath: '/tmp/compat.mp4',
      size: 42,
      mimeType: 'video/mp4' as const,
    }));
    const upload = vi.fn(async (absPath: string, opts: { contentType?: string; extHint?: string }) => ({
      key: `oss/${absPath}`,
      size: 42,
      contentType: opts.contentType ?? 'application/octet-stream',
    }));

    const first = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-a',
      dedupKey: 'k:a',
      reuseKey: 'r:a',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 5,
      videoCompat: 'mp4',
      reusable: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat,
      upload,
    });
    await vi.waitFor(() => expect(jobs.get(first.transferId)?.state).toBe('done'));
    expect(upload).toHaveBeenCalledWith(
      '/tmp/compat.mp4',
      expect.objectContaining({ contentType: 'video/mp4', extHint: '.mp4' }),
    );
    expect(jobs.get(first.transferId)).toMatchObject({
      size: 42,
      mimeType: 'video/mp4',
    });

    const skipped = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-a',
      dedupKey: 'k:a',
      reuseKey: 'r:a',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 5,
      videoCompat: 'mp4',
      reusable: true,
      skipCache: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat,
      upload,
    });
    await vi.waitFor(() => expect(jobs.get(skipped.transferId)?.state).toBe('done'));
    expect(upload).toHaveBeenCalledTimes(2);

    const otherOwner = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-b',
      dedupKey: 'k:a',
      reuseKey: 'r:a',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 5,
      videoCompat: 'mp4',
      reusable: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat,
      upload,
    });
    await vi.waitFor(() => expect(jobs.get(otherOwner.transferId)?.state).toBe('done'));
    expect(upload).toHaveBeenCalledTimes(3);
  });

  it('deduplicates concurrent promises in createSingleFlightMap and cleans up after settlement', async () => {
    const sf = createSingleFlightMap<string>();
    let resolveWork!: (value: string) => void;
    const work = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveWork = resolve;
        }),
    );

    const a = sf.run('same', work);
    const b = sf.run('same', work);
    expect(sf.size()).toBe(1);
    resolveWork('ok');
    expect(await Promise.all([a, b])).toEqual(['ok', 'ok']);
    expect(work).toHaveBeenCalledTimes(1);
    expect(sf.size()).toBe(0);
  });

  it('never deduplicates reusable:false exports with reusable:true streams and aborts on owner switch', async () => {
    const coordinator = createExportUploadCoordinator<ExportJobState>();
    const jobs = new Map<string, ExportJobState>();
    let seq = 0;
    const resolvers: Array<(value: { key: string; size: number; contentType: string }) => void> = [];
    const upload = vi.fn(
      () =>
        new Promise<{ key: string; size: number; contentType: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const streamJob = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-1',
      dedupKey: 'shared-key',
      reuseKey: 'shared-reuse',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 1,
      reusable: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat: async () => null,
      upload,
    });
    const exportJob = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-1',
      dedupKey: 'shared-key',
      reuseKey: 'shared-reuse',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 1,
      reusable: false,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat: async () => null,
      upload,
    });
    expect(exportJob.transferId).not.toBe(streamJob.transferId);
    expect(upload).toHaveBeenCalledTimes(2);
    for (const resolve of resolvers) {
      seq += 1;
      resolve({ key: `oss/k-${seq}`, size: 100, contentType: 'video/webm' });
    }
    await vi.waitFor(() => expect(jobs.get(exportJob.transferId)?.state).toBe('done'));

    let ownerAlive = true;
    const guarded = startCoordinatedExportJob(coordinator, {
      ownerScope: 'owner-2',
      dedupKey: 'k-guard',
      reuseKey: 'r-guard',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 1,
      videoCompat: 'mp4',
      reusable: true,
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      assertCurrent: () => {
        if (!ownerAlive) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
      },
      resolveCompat: async () => {
        ownerAlive = false;
        return null;
      },
      upload,
    });
    await vi.waitFor(() => expect(jobs.get(guarded.transferId)?.state).toBe('error'));
    expect(coordinator.lookupReusable('r-guard')).toBeNull();
  });

  it('rejects reusable cache hits when assertCurrent fails before start', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'export-cache-core-'));
    try {
      await writeFile(path.join(dir, 'sample.txt'), 'hello', 'utf8');
      const exports = createFileExports(() => {});
      let current = true;
      const upload = vi.fn(async () => ({ key: 'oss/sample', size: 5, contentType: 'text/plain' }));
      const makeScope = () => ({
        ownerScope: 'owner-1',
        dedupScope: ['ctrl-1'],
        assertCurrent: () => {
          if (!current) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
        },
        resolveCompat: async () => null,
        upload,
      });

      const first = await exports.start(dir, { relPath: 'sample.txt', reusable: true }, makeScope);
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error('expected first export to start');
      await vi.waitFor(() => expect(exports.status(first.transferId)).toMatchObject({ ok: true, state: 'done', key: 'oss/sample' }));

      current = false;
      const blocked = await exports.start(dir, { relPath: 'sample.txt', reusable: true }, makeScope);
      expect(blocked).toMatchObject({ ok: false, message: expect.stringContaining('DEVICE_LINK_SCOPE_CHANGED') });
      expect(upload).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('allows exporting files under the filesystem root while still rejecting symlink escapes', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'export-cache-root-')));
    const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'export-cache-outside-')));
    try {
      const sampleFile = path.join(dir, 'sample.txt');
      await writeFile(sampleFile, 'hello', 'utf8');
      await writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8');
      await symlink(path.join(outside, 'secret.txt'), path.join(dir, 'escape.txt'), 'file');

      const exports = createFileExports(() => {});
      const upload = vi.fn(async () => ({ key: 'oss/sample', size: 5, contentType: 'text/plain' }));
      const makeScope = () => ({
        ownerScope: 'owner-1',
        dedupScope: ['ctrl-1'],
        assertCurrent: () => {},
        resolveCompat: async () => null,
        upload,
      });

      const fsRoot = path.parse(dir).root;
      const relPath = path.relative(fsRoot, sampleFile).split(path.sep).join('/');
      const started = await exports.start(fsRoot, { relPath }, makeScope);
      expect(started).toMatchObject({ ok: true });
      if (started.ok) {
        await vi.waitFor(() =>
          expect(exports.status(started.transferId)).toMatchObject({ ok: true, state: 'done', key: 'oss/sample' }),
        );
      }

      const escaped = await exports.start(dir, { relPath: 'escape.txt' }, makeScope);
      expect(escaped).toMatchObject({ ok: false, message: expect.stringContaining('path escapes workdir') });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
