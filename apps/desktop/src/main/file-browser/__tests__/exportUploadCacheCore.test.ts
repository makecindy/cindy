import { describe, expect, it, vi } from 'vitest';
import {
  cancelCoordinatedExportJob,
  createExportUploadCoordinator,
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

  it.each(['one-cancelled', 'all-cancelled'] as const)(
    'stops a shared upload only after every subscriber cancels: %s',
    async (mode) => {
      const coordinator = createExportUploadCoordinator<ExportJobState>();
      const jobs = new Map<string, ExportJobState>();
      const uploads: Array<{ signal: AbortSignal; finish: () => void }> = [];
      const onError = vi.fn();
      const start = () =>
        startCoordinatedExportJob(coordinator, {
          ownerScope: 'owner-1',
          dedupKey: 'shared-key',
          reuseKey: 'shared-reuse',
          realAbs: '/repo/large.mp4',
          initialSize: 100,
          mtimeMs: 1,
          reusable: true,
          jobs,
          setTerminal: (id, job) => jobs.set(id, job),
          resolveCompat: async () => null,
          onError,
          upload: (_path, { signal }) =>
            new Promise((resolve, reject) => {
              uploads.push({
                signal,
                finish: () => resolve({ key: 'oss/shared', size: 100, contentType: 'video/mp4' }),
              });
              signal.addEventListener('abort', () => reject(new Error('UPLOAD_CANCELLED')));
            }),
        });
      const first = start();
      const second = start();
      expect(second.transferId).toBe(first.transferId);
      expect(second.subscriptionId).not.toBe(first.subscriptionId);
      expect(uploads).toHaveLength(1);

      cancelCoordinatedExportJob(jobs, first.transferId, first.subscriptionId!);
      cancelCoordinatedExportJob(jobs, first.transferId, first.subscriptionId!);
      cancelCoordinatedExportJob(jobs, first.transferId, '');
      expect(uploads[0].signal.aborted).toBe(false);

      if (mode === 'one-cancelled') {
        uploads[0].finish();
        await vi.waitFor(() => expect(jobs.get(second.transferId)?.state).toBe('done'));
        expect(jobs.get(second.transferId)?.key).toBe('oss/shared');
        return;
      }

      cancelCoordinatedExportJob(jobs, second.transferId, second.subscriptionId!);
      expect(uploads[0].signal.aborted).toBe(true);
      const restarted = start();
      expect(restarted.transferId).not.toBe(first.transferId);
      expect(uploads).toHaveLength(2);
      await vi.waitFor(() => expect(jobs.get(first.transferId)?.state).toBe('error'));
      expect(onError).not.toHaveBeenCalled();
      expect(coordinator.findInFlight('shared-key')).toBe(restarted.transferId);
      uploads[1].finish();
      await vi.waitFor(() => expect(jobs.get(restarted.transferId)?.state).toBe('done'));
    },
  );

  it('does not start uploading when the export is cancelled during video conversion', async () => {
    const jobs = new Map<string, ExportJobState>();
    const upload = vi.fn(async () => ({ key: 'oss/unused', size: 1, contentType: 'video/mp4' }));
    const started = startCoordinatedExportJob(createExportUploadCoordinator<ExportJobState>(), {
      ownerScope: 'owner-1',
      dedupKey: 'k',
      reuseKey: 'r',
      realAbs: '/repo/clip.webm',
      initialSize: 100,
      mtimeMs: 1,
      videoCompat: 'mp4',
      jobs,
      setTerminal: (id, job) => jobs.set(id, job),
      resolveCompat: (_path, signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(null))),
      upload,
    });
    cancelCoordinatedExportJob(jobs, started.transferId, started.subscriptionId!);
    await vi.waitFor(() => expect(jobs.get(started.transferId)?.state).toBe('error'));
    expect(upload).not.toHaveBeenCalled();
  });
});
