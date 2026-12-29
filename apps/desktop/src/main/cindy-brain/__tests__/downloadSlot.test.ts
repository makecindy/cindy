import { it, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const guarded = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ guardedOutboundFetch: guarded.fetch }));
import { GhostConfirmDialogBridge } from '../ghostConfirmDialogBridge';
import { PluginDownloadSlot } from '../downloadSlot';
import { PluginDownloadCache } from '../downloadCache';
import type { InstalledGhost } from '../../../shared/ghost';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge';

import { createDownloader } from '../../downloader';
import { createHash } from 'node:crypto';

it('rechecks replacement quota only after a real downloader cache miss and before network', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-miss-quota-')));
  const original = PluginDownloadCache.prototype.reserve;
  const reserve = vi.spyOn(PluginDownloadCache.prototype, 'reserve').mockImplementation(function (this: PluginDownloadCache, root, dir, bytes, replacing) {
    if (replacing) throw Error('Download cache is full');
    return original.call(this, root, dir, bytes, replacing);
  });
  const download = createDownloader();
  let target = '';
  guarded.fetch.mockReset();
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: id => path.join(root, id), scope: () => 'owner', send() {},
    getGhost: () => ({ enabled: true, approval: {}, manifest: { node: {}, network: { hosts: ['github.com'] } } }) as unknown as InstalledGhost,
    download: async options => {
      if (!target) await fs.writeFile(options.targetPath, 'ok');
      target = options.targetPath;
      return download(options);
    },
  });
  try {
    const request = { kind: 'start', id: 'same', url: 'https://github.com/file', bytes: 2, sha256: createHash('sha256').update('ok').digest('hex') };
    expect(await slot.handle('p', request)).toMatchObject({ ok: true });
    expect(reserve.mock.calls.some(x => x[3])).toBe(false);
    await fs.writeFile(target, 'no');
    expect(await slot.handle('p', request)).toMatchObject({ ok: false });
    expect(reserve.mock.calls.filter(x => x[3])).toHaveLength(1);
    expect(guarded.fetch).not.toHaveBeenCalled();
    expect(await fs.readFile(target, 'utf8')).toBe('no');
    await expect(fs.stat(target + '.part')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    reserve.mockRestore(); await slot.stopAndWait(); await fs.rm(root, { recursive: true, force: true });
  }
});
it('drains a destroyed page before a new page resumes the same download id', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-page-')));
  let oldPage = true, calls = 0, started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,root: id => path.join(root,id),scope:()=> 'owner',send(){},
    getGhost:()=>({enabled:true,approval:{},manifest:{node:{},network:{hosts:['github.com']}}}) as unknown as InstalledGhost,
    download:async o => {
      if (++calls === 1) {
        await new Promise<void>(resolve => { o.signal!.addEventListener('abort',()=>resolve(),{once:true}); started(); });
        await cleanup;
        throw Error('old page stopped');
      }
      await fs.writeFile(o.targetPath,'ok');
      return {path:o.targetPath,size:2,sha256:o.sha256,fromCache:false,durationMs:1,resumedFromBytes:0};
    }});
  try {
    const request={kind:'start',id:'same',url:'https://github.com/file',sha256:'a'.repeat(64),bytes:2};
    const old = slot.handle('p',request,()=>oldPage);
    await ready; oldPage=false;
    const fresh = slot.handle('p',request,()=>true);
    await Promise.resolve(); expect(calls).toBe(1);
    release();
    expect(await old).toMatchObject({ok:false});
    expect(await fresh).toMatchObject({ok:true});
    expect(calls).toBe(2);
  } finally { release(); await slot.stopAndWait(); await fs.rm(root,{recursive:true,force:true}); }
});
it('admits 8 GiB archives and rejects an extra byte before invoking the downloader', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-size-')));
  const download = vi.fn(async () => { throw new Error('fixture stops before allocating bytes'); });
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch, root: id => path.join(root,id), scope: () => 'owner', send() {}, download,
    getGhost: () => ({enabled:true,approval:{},manifest:{node:{},network:{hosts:['github.com']}}}) as unknown as InstalledGhost,
  });
  try {
    const request = {kind:'start',id:'large',url:'https://github.com/file',sha256:'a'.repeat(64),bytes:8*1024**3};
    await slot.handle('p',request);
    expect(download).toHaveBeenCalledOnce();
    expect(download.mock.calls[0]).toEqual([expect.objectContaining({expectedSize:8*1024**3,maxBytes:8*1024**3})]);
    await slot.handle('p',{...request,id:'too-large',bytes:request.bytes+1});
    await slot.handle('p',{...request,id:'null-size',bytes:null});
    expect(download).toHaveBeenCalledOnce();
    const { bytes: _bytes, ...withoutSize } = request;
    await slot.handle('p',{...withoutSize,id:'unknown'});
    expect(download.mock.calls[1]).toEqual([expect.objectContaining({expectedSize:undefined,maxBytes:8*1024**3})]);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});
it('learns an omitted size from the response before writing and rejects a response without one', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-unknown-size-')));
  const body = 'signed-artifact';
  const sha256 = createHash('sha256').update(body).digest('hex');
  const events: any[] = [];
  const reserve = vi.spyOn(PluginDownloadCache.prototype, 'reserve');
  let overflowPulls = 0;
  const overflowing = () => new ReadableStream<Uint8Array>({
    pull(c) { if (++overflowPulls > 100) c.close(); else c.enqueue(new Uint8Array([0x61])); },
  });
  guarded.fetch.mockReset().mockImplementation(async (url: string) => ({
    response: url.endsWith('/sized')
      ? new Response(body, { headers: { 'content-length': String(body.length) } })
      : url.endsWith('/overflow')
        ? new Response(overflowing(), { headers: { 'content-length': '3' } })
        : new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } })),
  }));
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch, root: id => path.join(root, id), scope: () => 'owner',
    send: (_, event) => events.push(event), download: createDownloader(),
    getGhost: () => ({ enabled: true, approval: {}, manifest: { node: {}, network: { hosts: ['github.com'] } } }) as unknown as InstalledGhost,
  });
  try {
    expect(await slot.handle('p', { kind: 'start', id: 'sized', url: 'https://github.com/sized', sha256 }))
      .toMatchObject({ ok: true, bytes: body.length, sha256 });
    expect(reserve.mock.calls.filter(call => call[3]).map(call => call[2])).toEqual([body.length]);
    expect(events.filter(e => e.data.phase === 'downloading').at(-1).data)
      .toMatchObject({ loaded: body.length, total: body.length, percent: 100 });
    expect(await slot.handle('p', { kind: 'start', id: 'unsized', url: 'https://github.com/unsized', sha256 }))
      .toMatchObject({ ok: false });
    expect(await slot.handle('p', { kind: 'start', id: 'overflow', url: 'https://github.com/overflow', sha256 }))
      .toMatchObject({ ok: false });
    expect(overflowPulls).toBeLessThan(10);
    const files = (await fs.readdir(path.join(root, 'p'), { recursive: true })).map(f => path.basename(String(f)));
    expect(files.filter(name => name.startsWith('artifact'))).toEqual(['artifact']);
  } finally {
    reserve.mockRestore(); await slot.stopAndWait(); await fs.rm(root, { recursive: true, force: true });
  }
});
it('keeps display progress monotonic across restart retries and resets for a new request', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-progress-')));
  const events: any[] = [];
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'owner',
    send: (_, event) => events.push(event),
    getGhost: () =>
      ({
        enabled: true,
        approval: {},
        manifest: { node: {}, network: { hosts: ['github.com'] } },
      }) as unknown as InstalledGhost,
    download: async (o) => {
      expect(o.timeout?.totalMs).toBe(2 * 60 * 60 * 1000);
      for (const loaded of [0, 6, 0, 2, 8, 10]) {
        o.onProgress?.({ loaded, total: 10, percent: loaded * 10, speedBps: 2 });
      }
      await fs.writeFile(o.targetPath, '0123456789');
      return {
        path: o.targetPath,
        size: 10,
        sha256: o.sha256,
        fromCache: false,
        durationMs: 1,
        resumedFromBytes: 0,
      };
    },
  });
  try {
    for (const id of ['first', 'second']) {
      expect(
        await slot.handle('p', {
          kind: 'start',
          id,
          url: 'https://github.com/file',
          sha256: 'a'.repeat(64),
          bytes: 10,
        }),
      ).toMatchObject({ ok: true });
      const progress = events.filter((e) => e.data.id === id && e.data.phase === 'downloading');
      expect(progress.map((e) => e.data.loaded)).toEqual([0, 6, 6, 6, 8, 10]);
      expect(progress.map((e) => e.data.percent)).toEqual([0, 60, 60, 60, 80, 100]);
      expect(progress.every((e) => e.data.speedBps === 2)).toBe(true);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
it('a destroyed caller cannot enter Node after a delayed lease, even if the plugin remains enabled', async () => {
  let finish!: () => void;
  const barrier = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const release = vi.fn();
  const acquire = vi
    .spyOn(PluginDownloadCache.prototype, 'acquire')
    .mockImplementation(async () => {
      await barrier;
      return { path: '/fixture/artifact', release };
    });
  let active = true;
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: () => '/fixture',
    scope: () => 'owner',
    send() {},
    getGhost: () => ({ enabled: true, approval: {}, manifest: { node: {} } }) as InstalledGhost,
    download: async () => {
      throw Error('unused');
    },
  });
  const run = vi.fn(async () => ({ ok: true }));
  try {
    const request = slot.withNodeDownloads(
      'p',
      { downloadTokens: { archive: 'receipt' } },
      run,
      () => active,
    );
    expect(acquire).toHaveBeenCalledOnce();
    active = false;
    finish();
    expect(await request).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(await slot.withNodeDownloads('p', {}, run, () => active)).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
  } finally {
    finish();
    acquire.mockRestore();
  }
});
it('shutdown drains cancelled downloads and rejects new downloads and Node handoffs', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-shutdown-')));
  let started!: () => void, finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const drained = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'anonymous',
    send() {},
    getGhost: () =>
      ({
        enabled: true,
        approval: {},
        manifest: { node: {}, network: { hosts: ['github.com'] } },
      }) as unknown as InstalledGhost,
    download: async (options) => {
      started();
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener('abort', () => resolve(), { once: true }),
      );
      await drained;
      throw Error('aborted');
    },
  });
  const request = {
    kind: 'start',
    id: 'x',
    url: 'https://github.com/file',
    sha256: 'a'.repeat(64),
    bytes: 2,
  };
  try {
    const work = slot.handle('p', request);
    await ready;
    let stopped = false;
    const stop = slot.stopAndWait().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(await slot.handle('p', { ...request, id: 'later' })).toMatchObject({ ok: false });
    expect(
      await slot.withNodeDownloads('p', {}, async () => {
        throw Error('must not run');
      }),
    ).toMatchObject({ ok: false });
    finish();
    await stop;
    await work;
    await slot.removePlugin('p');
    await expect(fs.stat(path.join(root, 'p'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    finish();
    await fs.rm(root, { recursive: true, force: true });
  }
});
it('restricts redirects, rejects arbitrary paths and isolates owner delivery', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-download-test-')));
  let scope = 'a';
  const events: unknown[] = [];
  const ghost = {
    enabled: true,
    approval: { state: 'approved' },
    manifest: { node: {}, network: { hosts: ['github.com'] } },
  } as unknown as InstalledGhost;
  let calls = 0;
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => scope,
    getGhost: () => ghost,
    send: (_, e) => events.push(e),
    download: async (o) => {
      calls++;
      expect(o.isUrlAllowed!('https://evil.invalid/file')).toBe(false);
      expect(o.isUrlAllowed!('http://github.com/file')).toBe(false);
      expect(o.isUrlAllowed!('https://github.com/other')).toBe(true);
      expect(o.request).toBeTypeOf('function');
      o.onProgress?.({ loaded: 1, total: 2, percent: 50, speedBps: 1 });
      scope = 'b';
      return {
        path: o.targetPath,
        size: 2,
        sha256: o.sha256,
        fromCache: false,
        durationMs: 1,
        resumedFromBytes: 0,
      };
    },
  });
  const req = {
    kind: 'start',
    id: 'x',
    url: 'https://github.com/file',
    sha256: 'a'.repeat(64),
    bytes: 2,
  };
  try {
    expect(await slot.handle('p', { ...req, targetPath: '/tmp/arbitrary' })).toMatchObject({
      ok: false,
    });
    expect(calls).toBe(0);
    expect(await slot.handle('p', req)).toMatchObject({ ok: false });
    expect(calls).toBe(1);
    expect(events.filter((x: any) => x.data.phase === 'completed')).toHaveLength(0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
it('cancel drains the matching request before acknowledging an immediate same-id retry', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-download-test-')));
  const ghost = {
    enabled: true,
    approval: {},
    manifest: { node: {}, network: { hosts: ['github.com'] } },
  } as unknown as InstalledGhost;
  let started!: () => void;
  const ready = new Promise<void>((r) => (started = r));
  let finish!: () => void;
  const cleanup = new Promise<void>((r) => (finish = r));
  let calls = 0;
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'a',
    getGhost: () => ghost,
    send: () => {},
    download: async (o) => {
      if (++calls === 1) {
        await new Promise<void>((resolve) => {
          started();
          o.signal!.addEventListener('abort', () => resolve());
        });
        await cleanup;
        throw Error('aborted');
      }
      await fs.writeFile(o.targetPath, 'ok');
      return {
        path: o.targetPath,
        size: 2,
        sha256: o.sha256,
        fromCache: false,
        durationMs: 1,
        resumedFromBytes: 0,
      };
    },
  });
  try {
    const request = {
      kind: 'start',
      id: 'x',
      url: 'https://github.com/file',
      sha256: 'a'.repeat(64),
      bytes: 2,
    };
    const work = slot.handle('p', request);
    await ready;
    let acknowledged = false;
    const cancel = slot.handle('p', { kind: 'cancel', id: 'x' }).then(() => {
      acknowledged = true;
    });
    await Promise.resolve();
    expect(acknowledged).toBe(false);
    finish();
    await cancel;
    expect(await work).toMatchObject({ ok: false, message: '下载已取消' });
    expect(await slot.handle('p', request)).toMatchObject({ ok: true });
    expect(calls).toBe(2);
  } finally {
    finish();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('hands opaque receipts only to the owning Node call and preserves legacy params', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-receipt-test-')));
  const alias = root + '-alias';
  const outside = root + '-outside';
  await fs.symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  let scope = 'a';
  const ghost = {
    enabled: true,
    approval: { revision: 'a' },
    manifest: { node: {}, network: { hosts: ['github.com'] } },
  } as unknown as InstalledGhost;
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: (id) => path.join(alias, id),
    scope: () => scope,
    getGhost: () => ghost,
    send: () => {},
    download: async (o) => {
      await fs.writeFile(o.targetPath, 'ok');
      return {
        path: o.targetPath,
        size: 2,
        sha256: o.sha256,
        fromCache: false,
        durationMs: 1,
        resumedFromBytes: 0,
      };
    },
  });
  const req = {
    kind: 'start',
    id: 'x',
    url: 'https://github.com/file',
    sha256: 'a'.repeat(64),
    bytes: 2,
  };
  try {
    const result = (await slot.handle('p', req)) as { ok: boolean; token: string };
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty('path');
    let called = 0;
    const run = async (payload: any) => {
      called++;
      expect(await fs.readFile(payload.params.downloads.archive, 'utf8')).toBe('ok');
      return { ok: true };
    };
    const payload = {
      type: 'node-request',
      method: 'unpack',
      downloadTokens: { archive: result.token },
      params: {},
    };
    expect(await slot.withNodeDownloads('other', payload, run)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    expect(await slot.withNodeDownloads('p', payload, run)).toEqual({ ok: true });
    expect(called).toBe(1);
    expect(
      await slot.withNodeDownloads('p', { ...payload, params: { downloads: {} } }, run),
    ).toMatchObject({ ok: false });
    scope = 'b';
    expect(await slot.withNodeDownloads('p', payload, run)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    scope = 'a';
    ghost.approval = { ...ghost.approval, revision: 'b' } as InstalledGhost['approval'];
    expect(await slot.withNodeDownloads('p', payload, run)).toMatchObject({ ok: false });
    const legacy = { type: 'node-request', params: ['legacy'] };
    expect(await slot.withNodeDownloads('p', legacy, async (p) => p)).toBe(legacy);
    await slot.removePlugin('p');
    await expect(fs.stat(path.join(root, 'p'))).rejects.toMatchObject({ code: 'ENOENT' });
    scope = 'a';
    await fs.mkdir(outside);
    await fs.symlink(
      outside,
      path.join(root, 'p'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(await slot.handle('p', req)).toMatchObject({ ok: false });
  } finally {
    await fs.unlink(alias);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

it('sends plugin downloads through the SSRF guard without credentials and stops for a revoked owner', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-download-test-')));
  let enabled = true;
  const ghost = {
    get enabled() {
      return enabled;
    },
    approval: {},
    manifest: { node: {}, network: { hosts: ['github.com'] } },
  } as unknown as InstalledGhost;
  const release = vi.fn(async () => {});
  const dispatchChecks: Array<() => void> = [];
  guarded.fetch.mockReset().mockImplementation(async (_url: string, _init: RequestInit, check: () => void) => {
    dispatchChecks.push(check);
    check();
    return { response: new Response('ok'), release };
  });
  const slot = new PluginDownloadSlot({ guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'a',
    getGhost: () => ghost,
    send: () => {},
    download: async (o) => {
      const init = { method: 'GET', redirect: 'manual' as const };
      const sent = await o.request!('https://github.com/file', init);
      expect(sent).toMatchObject({ release });
      expect(guarded.fetch).toHaveBeenCalledWith(
        'https://github.com/file',
        { ...init, credentials: 'omit' },
        expect.any(Function),
      );
      enabled = false;
      expect(() => dispatchChecks[0]()).toThrow(expect.objectContaining({ code: 'URL_POLICY' }));
      throw new Error('stop');
    },
  });
  try {
    expect(
      await slot.handle('p', {
        kind: 'start',
        id: 'g',
        url: 'https://github.com/file',
        sha256: 'a'.repeat(64),
        bytes: 2,
      }),
    ).toMatchObject({ ok: false });
    expect(guarded.fetch).toHaveBeenCalledOnce();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

const droidDownload = {
  id: 'artifact', url: 'https://downloads.factory.ai/droid.zip', bytes: 2,
  sha256: createHash('sha256').update('ok').digest('hex'),
};
const droidDownloadNote = { body: '<b>Install Droid</b>', confirmText: 'Get Droid' };

async function downloadConfirmationFixture(options: {
  deferred?: boolean; oldHost?: boolean; outcome?: 'confirmed' | 'declined' | 'timed-out';
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-byok-download-'));
  const host = 'downloads.factory.ai';
  const ghost = {
    enabled: true, approval: { state: 'approved', revision: 'r1' },
    manifest: { id: 'droid', name: 'Factory Droid', version: '0.1.13', node: {},
      ...(!options.deferred ? { network: { hosts: [host, 'factory.ai'] } } : {}) },
    ...(options.deferred ? { deferredDownloadHosts: [host] } : {}),
  } as unknown as InstalledGhost;
  const decision = Promise.withResolvers<'confirmed' | 'declined' | 'timed-out'>();
  if (options.outcome) decision.resolve(options.outcome);
  const confirm = vi.fn(() => decision.promise);
  const fetch = vi.fn(async () => ({ response: new Response('ok'), release: async () => {} }));
  const state = { scope: 'owner', pageActive: true };
  const slot = new PluginDownloadSlot({
    getGhost: () => ghost, root: id => path.join(root, id), scope: () => state.scope,
    send() {}, confirm, guardedFetch: fetch, download: createDownloader(),
  });
  const pipe = (payload: unknown) => slot.handle('droid', payload, () => state.pageActive);
  const page = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'droid' }), send: pipe,
    ...(options.oldHost ? {} : { supportsDownloadConfirm: true as const }),
  }).api;
  return { page, pipe, decision, confirm, fetch, root, state, ghost, slot,
    cleanup: async () => {
      decision.resolve('declined');
      await slot.stopAndWait();
      await fs.rm(root, { recursive: true, force: true });
    } };
}

it.each([true, false])('confirms before transfer without exposing a grant (deferred=%s)', async deferred => {
  const f = await downloadConfirmationFixture({ deferred });
  try {
    const input = { ...droidDownload, ...droidDownloadNote };
    const work = f.page.downloads.confirm!(input);
    input.url = 'https://downloads.factory.ai/different.zip';
    expect(f.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ghost: f.ghost, hostname: 'downloads.factory.ai', filename: 'droid.zip', bytes: 2, text: droidDownloadNote,
    }), expect.any(AbortSignal));
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await fs.readdir(f.root)).toEqual([]);
    f.decision.resolve('confirmed');
    const dl = await work;
    if (!dl.ok) throw Error(dl.message);
    expect(Object.keys(dl)).toEqual(['ok', 'start']);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await fs.readdir(f.root)).toEqual([]);
    const transfer = dl.start();
    await expect(dl.start()).resolves.toMatchObject({ ok: false });
    expect(await transfer).toMatchObject({ ok: true, bytes: 2, sha256: droidDownload.sha256, token: expect.any(String) });
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(droidDownload.url, expect.anything(), expect.any(Function));
    expect(f.confirm).toHaveBeenCalledOnce();
  } finally { await f.cleanup(); }
});

it.each(['deferred-declined', 'deferred-confirmed', 'manual', 'old-host'] as const)(
  'preserves direct start policy (%s)', async mode => {
    const deferred = mode.startsWith('deferred');
    const f = await downloadConfirmationFixture({ deferred, oldHost: mode === 'old-host' });
    try {
      expect(typeof f.page.downloads.confirm).toBe(mode === 'old-host' ? 'undefined' : 'function');
      if (mode !== 'old-host') {
        await expect(f.page.send({ ...droidDownload, ...droidDownloadNote, type: 'download-request', kind: 'confirm' }))
          .resolves.toMatchObject({ ok: false });
      }
      const work = f.page.downloads.start(droidDownload);
      if (deferred) {
        expect(f.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: undefined }), expect.any(AbortSignal));
        expect(f.fetch).not.toHaveBeenCalled();
      }
      f.decision.resolve(mode === 'deferred-declined' ? 'declined' : 'confirmed');
      if (mode === 'deferred-declined') {
        expect(await work).toMatchObject({ ok: false, cancelled: true });
        expect(f.fetch).not.toHaveBeenCalled();
      } else {
        expect(await work).toMatchObject({ ok: true, bytes: 2, sha256: droidDownload.sha256, token: expect.any(String) });
        expect(f.fetch).toHaveBeenCalledOnce();
      }
      if (!deferred) expect(f.confirm).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  },
);

it('returns cancellation for a declined explicit confirmation', async () => {
  const f = await downloadConfirmationFixture({ deferred: true, outcome: 'declined' });
  try {
    expect(await f.page.downloads.confirm!({ ...droidDownload, ...droidDownloadNote }))
      .toEqual({ ok: false, cancelled: true, message: '下载已取消' });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await fs.readdir(f.root)).toEqual([]);
  } finally { await f.cleanup(); }
});

it('rejects forged artifact fields and replay at the host boundary', async () => {
  const f = await downloadConfirmationFixture({ deferred: true, outcome: 'confirmed' });
  try {
    const reply = await f.pipe({ kind: 'confirm', ...droidDownload, ...droidDownloadNote }) as { ok: boolean; grant: string };
    expect(reply).toMatchObject({ ok: true, grant: expect.any(String) });
    const start = { kind: 'confirmed-start', ...droidDownload, grant: reply.grant };
    for (const change of [{ id: 'other' }, { url: droidDownload.url + '?other' }, { sha256: 'a'.repeat(64) }, { bytes: 3 }]) {
      await expect(f.pipe({ ...start, ...change })).resolves.toMatchObject({ ok: false });
    }
    await expect(f.page.send({ ...start, type: 'download-request' })).resolves.toMatchObject({ ok: false });
    expect(f.fetch).not.toHaveBeenCalled();
    const transfer = f.pipe(start);
    await expect(f.pipe(start)).resolves.toMatchObject({ ok: false });
    await expect(transfer).resolves.toMatchObject({ ok: true, bytes: 2 });
    await expect(f.pipe(start)).resolves.toMatchObject({ ok: false });
    expect(f.fetch).toHaveBeenCalledOnce();
  } finally { await f.cleanup(); }
});

it.each(['expired', 'disabled', 'disabled-then-enabled', 'replaced-page', 'updated', 'changed-approval', 'changed-owner', 'cancelled'] as const)(
  'rejects stale confirmation (%s)', async reason => {
    const f = await downloadConfirmationFixture({ deferred: true, outcome: 'confirmed' });
    try {
      const dl = await f.page.downloads.confirm!({ ...droidDownload, ...droidDownloadNote });
      if (!dl.ok) throw Error(dl.message);
      if (reason === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000);
      if (reason === 'disabled') f.ghost.enabled = false;
      if (reason === 'disabled-then-enabled') {
        f.ghost.enabled = false;
        f.slot.revokeConfirmations('droid');
        f.ghost.enabled = true;
      }
      if (reason === 'replaced-page') f.state.pageActive = false;
      if (reason === 'updated') f.ghost.manifest.version = '0.1.14';
      if (reason === 'changed-approval') f.ghost.approval = { ...f.ghost.approval, revision: 'r2' } as InstalledGhost['approval'];
      if (reason === 'changed-owner') f.state.scope = 'other-owner';
      if (reason === 'cancelled') await f.page.downloads.cancel({ id: droidDownload.id });
      expect(await dl.start()).toMatchObject({ ok: false });
      expect(f.fetch).not.toHaveBeenCalled();
      expect(await fs.readdir(f.root)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await f.cleanup();
    }
  },
);

it.each(['confirm', 'start'] as const)('separates confirmation timeout from cancellation (%s)', async kind => {
  vi.useFakeTimers();
  const dismiss = vi.fn();
  const bridge = new GhostConfirmDialogBridge({ timeoutMs: 1000, sendToWindow: () => ({ dismiss }) });
  const params = { ghostId: 'droid', ghostName: 'Factory Droid', body: '', confirmText: null, cancelText: null, danger: false };
  const root = vi.fn(() => '/unused');
  const download = vi.fn();
  const send = vi.fn();
  const slot = new PluginDownloadSlot({
    getGhost: () => ({ enabled: true, approval: { state: 'approved' },
      manifest: { node: {} }, deferredDownloadHosts: ['downloads.factory.ai'] }) as InstalledGhost,
    root, download, guardedFetch: vi.fn(), send, scope: () => 'owner',
    confirm: (_input, signal) => bridge.requestOutcome(params, undefined, signal),
  });
  const page = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'droid' }),
    send: payload => slot.handle('droid', payload), supportsDownloadConfirm: true }).api;
  try {
    const work = kind === 'confirm' ? page.downloads.confirm!({ ...droidDownload, ...droidDownloadNote }) : page.downloads.start(droidDownload);
    const legacy = bridge.request(params);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await work).toEqual({ ok: false, message: '下载确认超时' });
    expect(await legacy).toBe(false);
    if (kind === 'start') expect(send).toHaveBeenCalledExactlyOnceWith('droid', expect.objectContaining({ data: { id: droidDownload.id, phase: 'failed' } }));
    else expect(send).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(2);
    expect(root).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  } finally {
    bridge.cancelAll();
    await slot.stopAndWait();
    vi.useRealTimers();
  }
});

it.each(['confirm', 'start'] as const)('dismisses a download confirmation when the caller leaves (%s)', async kind => {
  vi.useFakeTimers();
  const dismiss = vi.fn();
  const bridge = new GhostConfirmDialogBridge({ timeoutMs: 1000, sendToWindow: () => ({ dismiss }) });
  const params = { ghostId: 'droid', ghostName: 'Factory Droid', body: '', confirmText: null, cancelText: null, danger: false };
  const download = vi.fn();
  let active = true;
  const slot = new PluginDownloadSlot({
    getGhost: () => ({ enabled: true, approval: { state: 'approved' },
      manifest: { node: {} }, deferredDownloadHosts: ['downloads.factory.ai'] }) as InstalledGhost,
    root: vi.fn(), download, guardedFetch: vi.fn(), send: vi.fn(), scope: () => 'owner',
    confirm: (_input, signal) => bridge.requestOutcome(params, undefined, signal),
  });
  try {
    const request = slot.handle('droid', { ...droidDownload, kind, ...(kind === 'confirm' ? droidDownloadNote : {}) }, () => active);
    active = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(dismiss).toHaveBeenCalledOnce();
    await expect(request).resolves.toMatchObject({ ok: false, cancelled: true });
    expect(download).not.toHaveBeenCalled();
  } finally {
    bridge.cancelAll();
    await slot.stopAndWait();
    vi.useRealTimers();
  }
});

it.each(['confirm', 'start'] as const)('reports unavailable confirmation rather than download failure (%s)', async kind => {
  const bridge = new GhostConfirmDialogBridge({ sendToWindow: () => false });
  const params = { ghostId: 'droid', ghostName: 'Factory Droid', body: '', confirmText: null, cancelText: null, danger: false };
  const download = vi.fn();
  const slot = new PluginDownloadSlot({
    getGhost: () => ({ enabled: true, approval: { state: 'approved' },
      manifest: { node: {} }, deferredDownloadHosts: ['downloads.factory.ai'] }) as InstalledGhost,
    root: vi.fn(), download, guardedFetch: vi.fn(), send: vi.fn(), scope: () => 'owner',
    confirm: (_input, signal) => bridge.requestOutcome(params, undefined, signal),
  });
  await expect(slot.handle('droid', { ...droidDownload, kind, ...(kind === 'confirm' ? droidDownloadNote : {}) }))
    .resolves.toEqual({ ok: false, message: 'Download confirmation is unavailable' });
  expect(download).not.toHaveBeenCalled();
});

it('keeps leased files intact across concurrent Node handoffs during removePlugin while blocking new acquires', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-slot-leases-')));
  const ghost = {
    enabled: true,
    approval: { revision: 'r1' },
    manifest: { node: {}, network: { hosts: ['github.com'] } },
  } as unknown as InstalledGhost;
  const slot = new PluginDownloadSlot({
    guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'owner',
    getGhost: () => ghost,
    send: () => {},
    download: async (o) => {
      const content = o.url.endsWith('/p') ? 'payload-p' : 'payload-q';
      await fs.writeFile(o.targetPath, content);
      return { path: o.targetPath, size: content.length, sha256: o.sha256, fromCache: false, durationMs: 1, resumedFromBytes: 0 };
    },
  });
  try {
    const resP = (await slot.handle('p', {
      kind: 'start', id: 'f1', url: 'https://github.com/p', sha256: 'a'.repeat(64), bytes: 9,
    })) as { ok: true; token: string };
    const resQ = (await slot.handle('q', {
      kind: 'start', id: 'f1', url: 'https://github.com/q', sha256: 'b'.repeat(64), bytes: 9,
    })) as { ok: true; token: string };
    expect(resP.ok).toBe(true);
    expect(resQ.ok).toBe(true);

    const entered1 = Promise.withResolvers<void>();
    const entered2 = Promise.withResolvers<void>();
    const release1 = Promise.withResolvers<void>();
    const release2 = Promise.withResolvers<void>();
    const check1 = Promise.withResolvers<void>();
    const check2 = Promise.withResolvers<void>();
    const reads: string[] = [];

    const payloadP = { type: 'node-request', downloadTokens: { archive: resP.token }, params: {} };
    const payloadQ = { type: 'node-request', downloadTokens: { archive: resQ.token }, params: {} };

    const call1 = slot.withNodeDownloads('p', payloadP, async (req: any) => {
      entered1.resolve();
      await check1.promise;
      reads.push('c1:' + await fs.readFile(req.params.downloads.archive, 'utf8'));
      await release1.promise;
      return { ok: true };
    });
    const call2 = slot.withNodeDownloads('p', payloadP, async (req: any) => {
      entered2.resolve();
      await check2.promise;
      reads.push('c2a:' + await fs.readFile(req.params.downloads.archive, 'utf8'));
      await release2.promise;
      reads.push('c2b:' + await fs.readFile(req.params.downloads.archive, 'utf8'));
      return { ok: true };
    });

    await Promise.all([entered1.promise, entered2.promise]);

    let removed = false;
    const removal = slot.removePlugin('p').then(() => {
      removed = true;
    });

    expect(
      await slot.withNodeDownloads('p', payloadP, async () => ({ ok: true })),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });

    expect(
      await slot.withNodeDownloads('q', payloadQ, async (req: any) => ({
        ok: true,
        text: await fs.readFile(req.params.downloads.archive, 'utf8'),
      })),
    ).toEqual({ ok: true, text: 'payload-q' });

    check1.resolve();
    check2.resolve();
    release1.resolve();
    expect(await call1).toEqual({ ok: true });

    expect(
      await slot.withNodeDownloads('q', payloadQ, async (req: any) => ({
        ok: true,
        text: await fs.readFile(req.params.downloads.archive, 'utf8'),
      })),
    ).toEqual({ ok: true, text: 'payload-q' });
    expect(removed).toBe(false);

    release2.resolve();
    expect(await call2).toEqual({ ok: true });
    await removal;
    expect(removed).toBe(true);
    expect(reads).toHaveLength(3);
    expect(new Set(reads)).toEqual(new Set(['c1:payload-p', 'c2a:payload-p', 'c2b:payload-p']));
    expect(reads.at(-1)).toBe('c2b:payload-p');
    await expect(fs.stat(path.join(root, 'p'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      await slot.withNodeDownloads('q', payloadQ, async (req: any) => ({
        ok: true,
        text: await fs.readFile(req.params.downloads.archive, 'utf8'),
      })),
    ).toEqual({ ok: true, text: 'payload-q' });
  } finally {
    await slot.stopAndWait();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('waits for an aborted in-flight download with an open part file without blocking other plugins and allows reinstall', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-slot-part-')));
  const ghost = {
    enabled: true,
    approval: { revision: 'r1' },
    manifest: { node: {}, network: { hosts: ['github.com'] } },
  } as unknown as InstalledGhost;
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const finishAbort = Promise.withResolvers<void>();
  let pCalls = 0;
  let partPath = '';
  const partState: { handle: fs.FileHandle | null } = { handle: null };
  const slot = new PluginDownloadSlot({
    guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'owner',
    getGhost: () => ghost,
    send: () => {},
    download: async (o) => {
      if (o.url.endsWith('/p') && ++pCalls === 1) {
        partPath = o.targetPath + '.part';
        partState.handle = await fs.open(partPath, 'w');
        await partState.handle.write('in-progress');
        started.resolve();
        await new Promise<void>((resolve) => {
          o.signal!.addEventListener('abort', () => {
            aborted.resolve();
            resolve();
          }, { once: true });
        });
        await finishAbort.promise;
        expect((await fs.stat(partPath)).isFile()).toBe(true);
        await partState.handle.write('-done');
        await partState.handle.close();
        partState.handle = null;
        throw new Error('aborted');
      }
      await fs.writeFile(o.targetPath, 'ok');
      return { path: o.targetPath, size: 2, sha256: o.sha256, fromCache: false, durationMs: 1, resumedFromBytes: 0 };
    },
  });
  try {
    const reqP = { kind: 'start', id: 'p1', url: 'https://github.com/p', sha256: 'a'.repeat(64), bytes: 2 };
    const reqQ = { kind: 'start', id: 'q1', url: 'https://github.com/q', sha256: 'b'.repeat(64), bytes: 2 };

    const workP = slot.handle('p', reqP);
    await started.promise;

    let removed = false;
    const removal = slot.removePlugin('p').then(() => {
      removed = true;
    });
    await aborted.promise;

    expect(
      await slot.handle('p', { ...reqP, id: 'p2' }),
    ).toMatchObject({ ok: false });

    const resQ = (await slot.handle('q', reqQ)) as { ok: true; token: string };
    expect(resQ.ok).toBe(true);
    expect(
      await slot.withNodeDownloads('q', { downloadTokens: { archive: resQ.token }, params: {} }, async (req: any) => ({
        ok: true,
        text: await fs.readFile(req.params.downloads.archive, 'utf8'),
      })),
    ).toEqual({ ok: true, text: 'ok' });

    expect(removed).toBe(false);
    expect((await fs.stat(partPath)).isFile()).toBe(true);

    finishAbort.resolve();
    expect(await workP).toMatchObject({ ok: false, cancelled: true });
    await removal;
    expect(removed).toBe(true);
    await expect(fs.stat(path.join(root, 'p'))).rejects.toMatchObject({ code: 'ENOENT' });

    expect(await slot.handle('p', reqP)).toMatchObject({ ok: true, token: expect.any(String) });
  } finally {
    finishAbort.resolve();
    await partState.handle?.close();
    await slot.stopAndWait();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('cancels stale slot removePlugin when assertCurrent invalidates during lease drain and preserves new generation files', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-slot-stale-')));
  let revision = 'r1';
  let body = 'gen1-old';
  const slot = new PluginDownloadSlot({
    guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'owner',
    getGhost: () => ({
      enabled: true,
      approval: { revision },
      manifest: { node: {}, network: { hosts: ['github.com'] } },
    }) as unknown as InstalledGhost,
    send: () => {},
    download: async (o) => {
      await fs.writeFile(o.targetPath, body);
      return { path: o.targetPath, size: body.length, sha256: o.sha256, fromCache: false, durationMs: 1, resumedFromBytes: 0 };
    },
  });
  try {
    const req = { kind: 'start', id: 'same', url: 'https://github.com/file', sha256: 'a'.repeat(64), bytes: 8 };
    const gen1 = (await slot.handle('p', req)) as { ok: true; token: string };
    expect(gen1.ok).toBe(true);

    const entered = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    const oldCall = slot.withNodeDownloads(
      'p',
      { downloadTokens: { archive: gen1.token }, params: {} },
      async () => {
        entered.resolve();
        await releaseOld.promise;
        return { ok: true };
      },
    );
    await entered.promise;

    let gen1Current = true;
    const oldRemoval = slot.removePlugin('p', undefined, 'owner', () => {
      if (!gen1Current) throw new Error('generation invalidated');
    });
    const oldOutcome = oldRemoval.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    expect(
      await slot.withNodeDownloads('p', { downloadTokens: { archive: gen1.token }, params: {} }, async () => ({ ok: true })),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });

    gen1Current = false;
    revision = 'r2';
    body = 'gen2-new';
    const gen2 = (await slot.handle('p', req)) as { ok: true; token: string };
    expect(gen2.ok).toBe(true);

    releaseOld.resolve();
    expect(await oldCall).toEqual({ ok: true });

    const settled = await oldOutcome;
    expect(settled.ok).toBe(false);
    if (!settled.ok) expect((settled.error as Error).message).toBe('generation invalidated');

    expect(
      await slot.withNodeDownloads('p', { downloadTokens: { archive: gen2.token }, params: {} }, async (r: any) => ({
        ok: true,
        text: await fs.readFile(r.params.downloads.archive, 'utf8'),
      })),
    ).toEqual({ ok: true, text: 'gen2-new' });

    await slot.removePlugin('p', undefined, 'owner', () => {});
    await expect(fs.stat(path.join(root, 'p'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      await slot.withNodeDownloads('p', { downloadTokens: { archive: gen2.token }, params: {} }, async () => ({ ok: true })),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
  } finally {
    await slot.stopAndWait();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('exits stale removePlugin while an aborted download is stuck and lets a new generation restart the same download id', async () => {
  vi.useFakeTimers();
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-slot-stuck-abort-')));
  const ghost = {
    enabled: true,
    approval: { revision: 'r1' },
    manifest: { node: {}, network: { hosts: ['github.com'] } },
  } as unknown as InstalledGhost;
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const releaseStuck = Promise.withResolvers<void>();
  let calls = 0;
  let partPath = '';
  const slot = new PluginDownloadSlot({
    guardedFetch: guarded.fetch,
    root: (id) => path.join(root, id),
    scope: () => 'owner',
    getGhost: () => ghost,
    send: () => {},
    download: async (o) => {
      if (++calls === 1) {
        partPath = o.targetPath + '.part';
        await fs.writeFile(partPath, 'stuck-part');
        started.resolve();
        await new Promise<void>((resolve) => {
          o.signal!.addEventListener('abort', () => {
            aborted.resolve();
            resolve();
          }, { once: true });
        });
        await releaseStuck.promise;
        throw new Error('aborted');
      }
      await fs.writeFile(o.targetPath, 'fresh-ok');
      return { path: o.targetPath, size: 8, sha256: o.sha256, fromCache: false, durationMs: 1, resumedFromBytes: 0 };
    },
  });
  try {
    const req = { kind: 'start', id: 'same', url: 'https://github.com/file', sha256: 'a'.repeat(64), bytes: 8 };
    const oldWork = slot.handle('p', req);
    await started.promise;

    let gen1Current = true;
    const oldRemoval = slot.removePlugin('p', undefined, 'owner', () => {
      if (!gen1Current) throw new Error('generation invalidated');
    });
    const oldOutcome = oldRemoval.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await aborted.promise;

    let pending = true;
    void oldOutcome.then(() => {
      pending = false;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(pending).toBe(true);

    gen1Current = false;
    await vi.advanceTimersByTimeAsync(250);
    await Promise.resolve();
    expect(pending).toBe(false);
    const settled = await oldOutcome;
    expect(settled.ok).toBe(false);
    if (!settled.ok) expect((settled.error as Error).message).toBe('generation invalidated');
    expect(await fs.readFile(partPath, 'utf8')).toBe('stuck-part');

    const freshWork = slot.handle('p', req);
    await Promise.resolve();
    expect(calls).toBe(1);

    releaseStuck.resolve();
    expect(await oldWork).toMatchObject({ ok: false, cancelled: true });
    const fresh = (await freshWork) as { ok: true; token: string };
    expect(fresh).toMatchObject({ ok: true, token: expect.any(String) });
    expect(calls).toBe(2);
    expect(
      await slot.withNodeDownloads('p', { downloadTokens: { archive: fresh.token }, params: {} }, async (r: any) => ({
        ok: true,
        text: await fs.readFile(r.params.downloads.archive, 'utf8'),
      })),
    ).toEqual({ ok: true, text: 'fresh-ok' });

    await slot.removePlugin('p', undefined, 'owner', () => {});
    await expect(fs.stat(path.join(root, 'p'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    releaseStuck.resolve();
    await slot.stopAndWait();
    vi.useRealTimers();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(['normal', 'scope-switched', 'cancelled'] as const)(
  'guards a queued same-id retry waiting on an aborted download (%s)',
  async (scenario) => {
    vi.useFakeTimers();
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-slot-queued-retry-')));
    let scope = 'owner-a';
    const ghost = {
      enabled: true,
      approval: { revision: 'r1' },
      manifest: { node: {}, network: { hosts: ['github.com'] } },
    } as unknown as InstalledGhost;
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const releaseStuck = Promise.withResolvers<void>();
    let calls = 0;
    const slot = new PluginDownloadSlot({
      guardedFetch: guarded.fetch,
      root: (id) => path.join(root, scope, id),
      scope: () => scope,
      getGhost: () => ghost,
      send: () => {},
      download: async (o) => {
        if (++calls === 1) {
          await fs.writeFile(o.targetPath + '.part', 'stuck-part');
          started.resolve();
          await new Promise<void>((resolve) => {
            o.signal!.addEventListener('abort', () => {
              aborted.resolve();
              resolve();
            }, { once: true });
          });
          await releaseStuck.promise;
          throw new Error('aborted');
        }
        await fs.writeFile(o.targetPath, 'fresh-ok');
        return { path: o.targetPath, size: 8, sha256: o.sha256, fromCache: false, durationMs: 1, resumedFromBytes: 0 };
      },
    });
    try {
      const req = { kind: 'start', id: 'same', url: 'https://github.com/file', sha256: 'a'.repeat(64), bytes: 8 };
      const oldWork = slot.handle('p', req, () => true);
      await started.promise;

      let gen1Current = true;
      const oldRemoval = slot.removePlugin('p', path.join(root, 'owner-a', 'p'), 'owner-a', () => {
        if (!gen1Current) throw new Error('generation invalidated');
      });
      const oldOutcome = oldRemoval.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await aborted.promise;

      gen1Current = false;
      await vi.advanceTimersByTimeAsync(250);
      expect((await oldOutcome).ok).toBe(false);

      const freshWork = slot.handle('p', req, () => true);
      await Promise.resolve();
      expect(calls).toBe(1);

      let cancelWork: Promise<unknown> | undefined;
      if (scenario === 'scope-switched') {
        scope = 'owner-b';
      } else if (scenario === 'cancelled') {
        cancelWork = slot.handle('p', { kind: 'cancel', id: 'same' });
      }

      releaseStuck.resolve();
      expect(await oldWork).toMatchObject({ ok: false, cancelled: true });
      if (cancelWork) expect(await cancelWork).toEqual({ ok: true });

      const fresh = await freshWork;
      if (scenario === 'normal') {
        expect(fresh).toMatchObject({ ok: true, token: expect.any(String) });
        expect(calls).toBe(2);
      } else if (scenario === 'scope-switched') {
        expect(fresh).toMatchObject({ ok: false });
        expect(calls).toBe(1);
        await expect(fs.stat(path.join(root, 'owner-b'))).rejects.toMatchObject({ code: 'ENOENT' });
      } else {
        expect(fresh).toMatchObject({ ok: false, cancelled: true });
        expect(calls).toBe(1);
      }
    } finally {
      releaseStuck.resolve();
      await slot.stopAndWait();
      vi.useRealTimers();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
