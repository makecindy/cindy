import { createHash } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { createPluginMediaReceipts, receivePluginMedia } from '../remotePluginMediaCore.js';

vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../ledger.js', () => ({
  hasRef: async () => false,
  withSessionMediaRefLock: (_db: unknown, _id: string, run: () => Promise<void>) => run(),
}));

const bytes = Buffer.from('676c54460200000018000000040000004a534f4e7b7d2020', 'hex');
const hash = createHash('sha256').update(bytes).digest('hex');
const url = 'cindy-media://blobs/' + hash + '.glb';
const mime = 'model/gltf-binary';
const local = { ok: true, url, mime_type: mime, local_path: '/managed/' + hash + '.glb' };

function setup() {
  const phases: string[] = [];
  let staged = '';
  let saved = false;
  const abort = new AbortController();
  const fetch = vi.fn(async (metadata: boolean) => {
    phases.push(metadata ? 'metadata' : 'fetch');
    return { size: bytes.length, mimeType: mime, ossKey: metadata ? '' : 'cindy/device-link/owner/file.glb' };
  });
  const confirm = vi.fn(async () => { phases.push('approve'); return { ok: true as const }; });
  const ingest = vi.fn(async () => { saved = true; phases.push('ingest'); return {} as never; });
  const download = vi.fn(async (_key: string, file: string, _expected?: unknown, progress?: (count: number) => void) => {
    progress?.(bytes.length);
    staged = file;
    await writeFile(file, bytes);
  });
  const input: Parameters<typeof receivePluginMedia>[0] = {
    receipt: { scope: 'task', original: url, device: 'peer', expires: Infinity },
    ownerId: 'owner', sessionId: 'task', signal: abort.signal,
    store: {
      resolveSafe: () => ({ absPath: local.local_path, hash, mimeType: mime }),
      mimeForExt: ext => ext === '.glb' ? mime : null,
    },
    ports: {
      captureTransfer: () => ({ downloadToFile: download, isCurrent: () => true }),
      ingestMedia: ingest, captureMediaRefCompensationScope: () => ({} as never),
    },
    assertCurrent() {},
    confirm,
    resolve: async () => saved ? local : { ok: false, errorCode: 'MEDIA_FILE_NOT_FOUND' },
    source: () => ({ assertCurrent() {}, fetch }),
  };
  return { input, phases, fetch, confirm, ingest, download, abort, staged: () => staged };
}

describe('on-demand remote plugin originals', () => {
  it('binds exact managed URLs to the receiving task, without accepting paths or stale handles', () => {
    let time = 0;
    const registry = createPluginMediaReceipts(() => time);
    const values = [url, { url }, 'xdt-file://open?path=/elsewhere', url + '?path=x', 'text ' + url];
    const issued = registry.issue(values, 'owner/task', 'source');
    const [a, b, ...rest] = issued.result as [string, { url: string }, ...string[]];
    expect(a).toMatch(/^cindy-plugin-media:\/\//);
    expect(a).toBe(b.url);
    expect(rest).toEqual(values.slice(2));
    expect(issued.remoteMedia?.sourceDeviceId).toBe('source');
    expect(registry.lookup(a, 'owner/task')).toMatchObject({ original: url, device: 'source' });
    expect(registry.lookup(a, 'other/task')).toBeUndefined();
    expect(registry.lookup(url, 'owner/task')).toBeUndefined();
    time = 31 * 60_000;
    expect(registry.lookup(a, 'owner/task')).toBeUndefined();
  });

  it('checks permission before transfer, verifies bytes, pins only to this task, and reuses the local copy', async () => {
    const f = setup();
    const progress = vi.fn();
    f.input.progress = progress;
    expect(await receivePluginMedia(f.input)).toMatchObject({ ...local, transfer: 'received', sha256: hash });
    expect(progress).toHaveBeenCalledWith(bytes.length, bytes.length);
    expect(f.phases).toEqual(['metadata', 'approve', 'fetch', 'ingest']);
    expect(f.download.mock.calls[0]![2]).toEqual({ size: bytes.length, sha256: hash });
    expect(f.ingest).toHaveBeenCalledWith(expect.objectContaining({
      buffer: bytes, refs: [expect.objectContaining({ refKind: 'session-attachment', refId: 'task' })],
    }), expect.anything());
    await expect(access(f.staged())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await receivePluginMedia(f.input)).toMatchObject({ ...local, transfer: 'local' });
    expect(f.download).toHaveBeenCalledTimes(1);
    expect(f.confirm).toHaveBeenCalledTimes(2);
  });

  it('does not fetch the original on denial or a permission change', async () => {
    for (const choice of [{ ok: false as const, errorCode: 'DENIED', message: 'denied' },
      { ok: true as const, isCurrent: () => false }]) {
      const f = setup();
      f.input.confirm = async () => choice;
      expect(await receivePluginMedia(f.input)).toMatchObject({ ok: false });
      expect(f.fetch).toHaveBeenCalledTimes(1);
      expect(f.download).not.toHaveBeenCalled();
      expect(f.ingest).not.toHaveBeenCalled();
    }
  });

  it('rejects an oversized file, another owner’s key, a truncated stream or a changed digest', async () => {
    for (const fault of ['oversize', 'owner', 'short', 'corrupt']) {
      const f = setup();
      if (fault === 'oversize') f.fetch.mockResolvedValue({ size: 60 * 1024 * 1024, mimeType: mime, ossKey: '' });
      if (fault === 'owner') f.fetch.mockResolvedValue({ size: bytes.length, mimeType: mime, ossKey: 'cindy/device-link/other/id' });
      if (fault === 'short' || fault === 'corrupt') f.download.mockImplementation(async (_key, file) => {
        await writeFile(file, fault === 'short' ? bytes.subarray(0, 4) : Buffer.alloc(bytes.length));
      });
      expect(await receivePluginMedia(f.input)).toMatchObject({ ok: false });
      if (fault === 'owner' || fault === 'oversize') expect(f.download).not.toHaveBeenCalled();
      expect(f.ingest).not.toHaveBeenCalled();
    }
  });

  it('cleans up a cancelled transfer, and lets an offline source be retried without regenerating', async () => {
    const f = setup();
    f.fetch.mockRejectedValueOnce(new Error('offline'));
    expect(await receivePluginMedia(f.input)).toMatchObject({ errorCode: 'REMOTE_MEDIA_UNAVAILABLE' });
    let partial = '';
    f.download.mockImplementationOnce(async (_key, file) => {
      partial = file;
      await writeFile(file, bytes);
      f.abort.abort();
    });
    expect(await receivePluginMedia(f.input)).toMatchObject({ errorCode: 'REMOTE_MEDIA_CANCELLED' });
    expect(f.ingest).not.toHaveBeenCalled();
    await expect(access(partial)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await receivePluginMedia({ ...f.input, signal: new AbortController().signal })).toMatchObject({ ok: true });
  });

  it('accepts a QuickTime original that starts with a movie atom instead of a file-type box', async () => {
    const movie = Buffer.from('00000008776964650000000c6d64617400000000', 'hex');
    const digest = createHash('sha256').update(movie).digest('hex');
    const original = 'cindy-media://blobs/' + digest + '.mov';
    const saved = { ok: true, url: original, mime_type: 'video/quicktime', local_path: '/managed/' + digest + '.mov' };
    const f = setup();
    let stored = false;
    f.input.receipt.original = original;
    f.input.store = {
      resolveSafe: () => ({ absPath: saved.local_path, hash: digest, mimeType: saved.mime_type }),
      mimeForExt: ext => ext === '.mov' ? saved.mime_type : null,
    };
    f.input.resolve = async () => stored ? saved : { ok: false, errorCode: 'MEDIA_FILE_NOT_FOUND' };
    f.ingest.mockImplementation(async () => { stored = true; return {} as never; });
    f.fetch.mockImplementation(async metadata => ({
      size: movie.length, mimeType: saved.mime_type, ossKey: metadata ? '' : 'cindy/device-link/owner/file.mov',
    }));
    f.download.mockImplementation(async (_key, file) => { await writeFile(file, movie); });
    expect(await receivePluginMedia(f.input)).toMatchObject({ ...saved, transfer: 'received', sha256: digest });
    expect(f.ingest).toHaveBeenCalledWith(
      expect.objectContaining({ buffer: movie, mimeType: 'video/quicktime' }), expect.anything(),
    );
  });
});
