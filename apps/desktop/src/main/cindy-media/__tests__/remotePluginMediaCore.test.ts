import { createHash } from 'node:crypto';
import { access, mkdtemp, writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { createPluginMediaReceipts, receivePluginMedia } from '../remotePluginMediaCore.js';

const fsHooks = vi.hoisted(() => ({ beforeRemove: undefined as undefined | (() => void | Promise<void>) }));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: vi.fn(actual.mkdtemp),
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await fsHooks.beforeRemove?.();
      return actual.rm(...args);
    },
  };
});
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
    warn: vi.fn(),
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

  it('returns no local path when the task loses access or is cancelled while temporary files are removed', async () => {
    for (const change of ['approval', 'generation', 'source', 'cancel']) {
      const f = setup();
      let current = true;
      let sourceCurrent = true;
      f.input.confirm = async () => ({ ok: true as const, isCurrent: () => change !== 'approval' || current });
      f.input.assertCurrent = () => { if (change === 'generation' && !current) throw new Error('STALE'); };
      f.input.source = () => ({
        assertCurrent() { if (!sourceCurrent) throw new Error('REVOKED'); },
        fetch: f.fetch,
      });
      let release!: () => void;
      let entered!: () => void;
      const blocked = new Promise<void>(resolve => { entered = resolve; });
      fsHooks.beforeRemove = () => new Promise<void>(resolve => { release = resolve; entered(); });
      const pending = receivePluginMedia(f.input);
      await blocked;
      current = false;
      if (change === 'source') sourceCurrent = false;
      if (change === 'cancel') f.abort.abort();
      release();
      const result = await pending;
      fsHooks.beforeRemove = undefined;
      expect(result).toMatchObject({ ok: false });
      expect(result).not.toHaveProperty('local_path');
    }
  });

  it('leaves an original it cannot retrieve as its own address, without a retrieval reference', () => {
    const svg = 'cindy-media://blobs/' + hash + '.svg';
    const issued = createPluginMediaReceipts().issue([svg], 'task', 'source');
    expect(issued.result).toEqual([svg]);
    expect(issued).not.toHaveProperty('remoteMedia');
  });

  it('only issues references that stay resolvable, and asks for smaller batches beyond the limit', () => {
    for (const count of [512, 513]) {
      const registry = createPluginMediaReceipts();
      registry.issue(['cindy-media://blobs/' + 'f'.repeat(64) + '.png'], 'task', 'source');
      const values = Array.from({ length: count }, (_, index) =>
        'cindy-media://blobs/' + index.toString(16).padStart(64, '0') + '.png');
      const issued = registry.issue([...values, values[0], values[count - 1]], 'task', 'source');
      const result = issued.result as string[];
      const handles = result.filter(value => value.startsWith('cindy-plugin-media://'));
      expect(new Set(handles).size).toBe(512);
      expect(handles.every(value => registry.lookup(value, 'task'))).toBe(true);
      expect(result[count]).toBe(result[0]);
      expect(result[count + 1]).toBe(result[count - 1]);
      expect(issued.remoteMedia!.hint.includes('分批查询')).toBe(count > 512);
      if (count > 512) expect(result[count - 1]).toBe(values[count - 1]);
    }
  });

  it('separates local storage failures from an unavailable source, and logs only controlled fields', async () => {
    const secret = '/Users/someone/private/' + hash;
    const fail = (code?: string) => Object.assign(new Error('failed at ' + secret), code ? { code } : {});
    const cases: Array<[(f: ReturnType<typeof setup>) => void, string, string, string, string]> = [
      [() => { vi.mocked(mkdtemp).mockRejectedValueOnce(fail('EACCES')); }, 'staging', 'local-storage', 'EACCES', 'REMOTE_MEDIA_STORAGE_FAILED'],
      [f => { f.download.mockRejectedValueOnce(fail('ENOSPC')); }, 'download', 'local-storage', 'ENOSPC', 'REMOTE_MEDIA_STORAGE_FAILED'],
      [f => { f.ingest.mockRejectedValueOnce(fail()); }, 'store', 'local-storage', 'UNKNOWN', 'REMOTE_MEDIA_STORAGE_FAILED'],
      [f => { f.download.mockRejectedValueOnce(fail('ECONNRESET')); }, 'download', 'remote', 'ECONNRESET', 'REMOTE_MEDIA_UNAVAILABLE'],
      [f => { f.input.source = () => { throw fail(); }; }, 'source', 'remote', 'UNKNOWN', 'REMOTE_MEDIA_UNAVAILABLE'],
      [f => { f.input.ports.captureTransfer = () => { throw fail(); }; }, 'source', 'remote', 'UNKNOWN', 'REMOTE_MEDIA_UNAVAILABLE'],
      [f => { f.fetch.mockRejectedValueOnce(fail(secret)); }, 'metadata', 'remote', 'UNKNOWN', 'REMOTE_MEDIA_UNAVAILABLE'],
    ];
    for (const [arrange, stage, category, code, errorCode] of cases) {
      const f = setup();
      arrange(f);
      expect(await receivePluginMedia(f.input)).toMatchObject({ ok: false, errorCode });
      expect(vi.mocked(f.input.warn).mock.calls).toEqual([
        ['remote plugin media retrieval failed', { stage, category, code }],
      ]);
    }
  });

  it('re-resolves after approval, so a reference or file removed while waiting returns no path', async () => {
    for (const stored of [true, false]) {
      const f = setup();
      let present = true;
      let saved = stored;
      f.input.resolve = async () => saved && present ? local : { ok: false, errorCode: 'MEDIA_FILE_NOT_FOUND' };
      f.ingest.mockImplementation(async () => { saved = true; return {} as never; });
      if (stored) f.input.confirm = async () => { present = false; return { ok: true as const }; };
      else fsHooks.beforeRemove = () => { present = false; };
      const result = await receivePluginMedia(f.input);
      fsHooks.beforeRemove = undefined;
      expect(result).toMatchObject({ ok: false });
      expect(result).not.toHaveProperty('local_path');
    }
  });

  it('ends as soon as it is cancelled while waiting for the source or for approval', async () => {
    for (const waiting of ['metadata', 'fetch', 'approval', 'local-approval']) {
      const f = setup();
      let entered!: () => void;
      const blocked = new Promise<void>(resolve => { entered = resolve; });
      let reject!: (error: Error) => void;
      const hang = () => new Promise<never>((_, fail) => { reject = fail; entered(); });
      const signals: Array<AbortSignal | undefined> = [];
      f.input.source = () => ({
        assertCurrent() {},
        fetch: async (metadata: boolean, _check: () => void, signal?: AbortSignal) => {
          signals.push(signal);
          return waiting === (metadata ? 'metadata' : 'fetch') ? hang() : f.fetch(metadata);
        },
      });
      if (waiting.endsWith('approval')) f.input.confirm = hang;
      if (waiting === 'local-approval') f.input.resolve = async () => local;
      const pending = receivePluginMedia(f.input);
      await blocked;
      f.abort.abort();
      expect(await pending).toMatchObject({ errorCode: 'REMOTE_MEDIA_CANCELLED' });
      expect(signals.every(signal => signal === f.abort.signal)).toBe(true);
      expect(f.download).not.toHaveBeenCalled();
      reject(new Error('late reply'));
    }
  });

  it('logs only known error codes, not whatever the other computer sends', async () => {
    for (const [code, logged] of [['SOMEONES_PRIVATE_LAPTOP', 'UNKNOWN'], ['ACCESS_REVOKED', 'ACCESS_REVOKED']]) {
      for (const error of [Object.assign(new Error('x'), { code }), new Error('x', { cause: { code } })]) {
        const f = setup();
        f.fetch.mockRejectedValueOnce(error);
        await receivePluginMedia(f.input);
        expect(f.input.warn).toHaveBeenCalledWith(expect.any(String), { stage: 'metadata', category: 'remote', code: logged });
      }
    }
  });
});
