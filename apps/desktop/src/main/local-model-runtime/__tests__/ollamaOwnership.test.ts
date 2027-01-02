import { createHash } from 'node:crypto';
import { onQuit } from '../../lifecycle.js';
import { installOfficialSidecar } from '../ollamaInstall.js';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginAppSessionBoundary } from '../../appSessionState.js';
import type { IpcHandler } from '../../maker-ipc/ipcHandlerRegistry.js';
import { registerLocalModelHandlers } from '../ipc.js';
import { getCustomProvider } from '../../maker-host/custom-provider-store.js';
import { createPausedPullStore } from '../pausedPullStore.js';
import { createLocalModelService, type LocalModelOwnerScope } from '../service.js';

vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os') & { default: typeof import('node:os') }>();
  const homedir = () => process.env.HOME || os.homedir();
  return { ...os, homedir, default: { ...os.default, homedir } };
});
vi.mock('../localConnectDetect.js', () => ({ detectLocalConnectPresets: async () => [] }));
vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));
vi.mock('../../maker-host/custom-provider-store.js', () => ({ getCustomProvider: vi.fn(async () => null) }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: vi.fn() }));

const logMocks = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn(), error: vi.fn(), fatal: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => logMocks }));

const name = 'fixture:latest';
const digest = 'sha256:' + 'a'.repeat(64);
const other = 'separate:latest';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'ollama-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function fixture(opts?: {
  wrapStore?: (store: ReturnType<typeof createPausedPullStore>) => ReturnType<typeof createPausedPullStore>;
}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'local-model-test-'));
  const root = path.join(dir, 'models');
  vi.stubEnv('OLLAMA_MODELS', root);
  await mkdir(path.join(root, 'blobs'), { recursive: true });
  const partial = path.join(root, 'blobs', digest.replace(':', '-') + '-partial');
  await writeFile(partial, 'synthetic');
  const rawStore = createPausedPullStore(path.join(dir, 'paused.json'));
  const store = opts?.wrapStore ? opts.wrapStore(rawStore) : rawStore;
  const deleted: string[] = [];
  const stopped: string[] = [];
  const owner: LocalModelOwnerScope = { dataOwnerId: 'first', generation: 1 };
  const state = {
    owner,
    changed: () => {},
    models: [] as { name: string }[],
    onPull: async () => {},
    streamImpl: null as null | ((model: string, emit: (event: { status: string; digest?: string; completed?: number; total?: number }) => void, signal?: AbortSignal) => Promise<void>),
    probe: (_url: string) => {},
    settle: async () => {},
    pulls: new Set<string>(),
    notifications: 0,
    touch: true,
  };
  const change = () => { state.owner = { dataOwnerId: 'second', generation: 2 }; };
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      let body = '';
      for await (const chunk of req) body += chunk;
      deleted.push(JSON.parse(body).model);
    }
    state.probe(req.url!);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '0.15.0', models: state.models }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const handlers = new Map<string, IpcHandler>();
  const service = createLocalModelService({
    platform: 'freebsd', pausedPullStore: store,
    fetchImpl: (url, init) => fetch(base + new URL(url).pathname, init),
    streamPull: async (model, emit, signal) => {
      if (state.streamImpl) return state.streamImpl(model, emit, signal);
      if (state.touch) await writeFile(partial, 'synthetic');
      await state.onPull();
      emit({ status: 'pulling', digest, completed: 5, total: 10 });
      state.pulls.add(model);
      if (!signal!.aborted) await once(signal!, 'abort');
      stopped.push(model);
      throw new Error('aborted');
    },
    waitForCancelledBlobs: async () => state.settle(),
  });
  const event = {};
  registerLocalModelHandlers({ handle(key, handler) { handlers.set(key, handler); } }, {
    service, currentOwnerSession: () => state.owner,
    assertTrustedSender: caller => expect(caller).toBe(event),
    refreshCatalog: async () => {}, broadcastChanged: () => { state.notifications++; state.changed(); },
    broadcastStatus: () => {}, broadcastPullProgress: () => {}, broadcastInstallProgress: () => {},
  });
  const call = async (key: string, ...args: unknown[]) => handlers.get('maker:local-model:' + key)!(event, ...args);
  async function start(target = name) {
    state.pulls.delete(target);
    const pending = call('pull', target).catch(e => e);
    await vi.waitFor(() => expect(state.pulls.has(target)).toBe(true));
    return { pending };
  }
  async function pause(target = name) {
    const { pending } = await start(target);
    await call('abort', 'pause', target);
    expect(await pending).toMatchObject({ stopped: 'pause' });
    expect((await store.read(target))?.digests).toEqual([digest]);
  }
  return { state, deleted, stopped, call, partial, root, store, service, change, start, pause,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it('pins the requesting session before awaiting the public delete status', async () => {
  await using f = await fixture();
  f.state.probe = url => { if (url === '/api/version') f.change(); };
  const result = await f.call('delete', name).catch(e => e);
  expect(f.deleted).toEqual([]);
  expect(result).toBeInstanceOf(Error);
  expect(f.state.notifications).toBe(0);
});

it('does not lose the original paused transfer when ownership changes during tags', async () => {
  await using f = await fixture();
  await f.pause();
  const before = await f.store.read(name);
  f.state.probe = url => { if (url === '/api/tags') f.change(); };
  const result = await f.call('discard-paused', 'fixture').catch(e => e);
  expect.soft(f.deleted).toEqual([]);
  expect.soft(await f.store.read(name)).toEqual(before);
  expect.soft(await readFile(f.partial, 'utf8').catch(() => null)).toBe('synthetic');
  expect(result).toBeInstanceOf(Error);
});

it('rejects cancellation by a replacement account without touching the first pull', async () => {
  await using f = await fixture();
  const first = f.state.owner;
  const { pending } = await f.start();
  f.change();
  const result = await f.call('abort', 'cancel', name).catch(e => e);
  const stopped = [...f.stopped];
  f.state.owner = first;
  await f.call('abort', 'pause', name);
  await pending;
  expect(stopped).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it('rejects a discard without a matching paused record', async () => {
  await using f = await fixture();
  const result = await f.call('discard-paused', other).catch(e => e);
  expect(f.deleted).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it('rejects a delete when a boundary came and went during the probe', async () => {
  await using f = await fixture();
  f.state.probe = () => beginAppSessionBoundary()();
  const result = await f.call('delete', name).catch(e => e);
  expect(f.deleted).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it('allows an explicit current delete but refuses a revoked service request before dispatch', async () => {
  await using f = await fixture();
  expect(await f.service.deleteInstalled(name, { owner: f.state.owner, ownerStillActive: () => false }))
    .toMatchObject({ ok: false, code: 'OWNER_CHANGED' });
  expect(f.deleted).toEqual([]);
  expect(await f.call('delete', name)).toMatchObject({ ok: true });
  expect(f.deleted).toEqual([name]);
  expect(f.state.notifications).toBe(1);
});

it('retains a paused checkpoint on revocation during settling and lets the original account resume', async () => {
  await using f = await fixture();
  const owner = f.state.owner;
  await f.pause();
  const before = await f.store.read(name);
  f.state.settle = async () => f.change();
  await expect(f.call('discard-paused', name)).rejects.toThrow();
  expect(await f.store.read(name)).toEqual(before);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  await expect(f.call('discard-paused', name)).rejects.toThrow();
  await expect(f.call('pull', name)).rejects.toThrow();
  expect(f.deleted).toEqual([]);
  f.state.owner = { ...owner, generation: 3 };
  f.state.settle = async () => {};
  const { pending } = await f.start();
  expect(await f.call('abort', 'cancel', 'fixture')).toEqual({ ok: true });
  expect(await pending).toMatchObject({ stopped: 'cancel' });
  expect(await f.store.read(name)).toBeNull();
  await expect(readFile(f.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.deleted).toEqual([]);
});

it('keeps both default-tag aliases busy after the pull stops until cancellation cleans its checkpoint', async () => {
  await using f = await fixture();
  const { pending } = await f.start();
  const settling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.state.settle = () => { settling.resolve(); return release.promise; };
  const cancel = f.call('abort', 'cancel', 'fixture');
  try {
    await Promise.race([cancel, settling.promise]);
    expect(await pending).toMatchObject({ stopped: 'cancel' });
    expect(await f.store.read(name)).not.toBeNull();
    for (const alias of [name, 'fixture']) {
      await expect(f.call('pull', alias)).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    }
  } finally {
    release.resolve();
    await cancel;
  }
  expect(await f.store.read(name)).toBeNull();
  await expect(readFile(f.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  await f.pause('fixture');
});

it('does not consume a replacement checkpoint or allow a second discard to race it', async () => {
  await using f = await fixture();
  await f.pause();
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.state.settle = () => { arrived.resolve(); return release.promise; };
  const first = f.call('discard-paused', name);
  await Promise.race([first, arrived.promise]);
  try {
    await expect(f.call('discard-paused', 'fixture')).rejects.toThrow();
    await expect(f.call('pull', name)).rejects.toThrow();
    await f.store.write({ name, status: 'paused', phase: 'paused', done: true }, ['sha256:replacement']);
  } finally {
    release.resolve();
  }
  await expect(first).rejects.toThrow();
  expect((await f.store.read(name))?.digests).toEqual(['sha256:replacement']);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  expect(f.deleted).toEqual([]);
});

it('keeps a replacement partial and the completed blob when discarding an old transfer', async () => {
  await using f = await fixture();
  await f.pause();
  const blob = f.partial.replace(/-partial$/, '');
  await writeFile(blob, 'installed');
  await writeFile(f.partial + '.next', 'replacement');
  await rename(f.partial + '.next', f.partial);
  expect(await f.call('discard-paused', name)).toEqual({ ok: true });
  expect(await readFile(f.partial, 'utf8')).toBe('replacement');
  expect(await readFile(blob, 'utf8')).toBe('installed');
  expect(f.deleted).toEqual([]);
});

it('preserves the shared partial until the last interested pull is cancelled', async () => {
  await using f = await fixture();
  await f.pause();
  const { pending } = await f.start(other);
  await f.call('discard-paused', name);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  expect(f.stopped).toEqual([name]);
  await f.call('abort', 'cancel', other);
  expect(await pending).toMatchObject({ stopped: 'cancel' });
  await expect(readFile(f.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.deleted).toEqual([]);
});

it('does not let a stale discard cancel a resumed active pull', async () => {
  await using f = await fixture();
  await f.pause();
  const { pending } = await f.start();
  await expect(f.call('discard-paused', name)).rejects.toThrow();
  expect(f.stopped).toEqual([name]);
  await f.call('abort', 'pause', name);
  await pending;
  await f.call('discard-paused', name);
  expect(await f.store.read(name)).toBeNull();
});

it('keeps unowned legacy checkpoints resumable without authorizing destructive cleanup', async () => {
  await using f = await fixture();
  await f.store.write({ name, status: 'paused', phase: 'paused', done: true }, [digest]);
  await expect(f.call('discard-paused', name)).rejects.toThrow();
  expect(await f.store.read(name)).not.toBeNull();
  await f.pause();
  await f.call('discard-paused', name);
  expect(f.deleted).toEqual([]);
  expect(await f.store.read(name)).toBeNull();
});

it('cancelling a synthetic reinstall preserves the published version and its archive', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ollama-reinstall-'));
  const root = path.join(dir, 'ollama-runtime');
  const previous = path.join(root, 'v1.1.1', 'ollama');
  const archive = path.join(root, 'downloads', 'fixture.tgz');
  const controller = new AbortController();
  try {
    for (const file of [previous, archive]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'keep');
    }
    await writeFile(path.join(root, 'current.json'), JSON.stringify({ version: '1.1.1', binary: previous }));
    await expect(installOfficialSidecar(dir, {
      platform: 'darwin', arch: 'arm64', signal: controller.signal,
      resolve: async () => ({ version: '1.1.1', assetName: 'fixture.tgz', sha256: 'ab'.repeat(32), sizeBytes: 12, url: 'https://fixture.invalid' }),
      download: async () => { controller.abort(); },
      extract: async () => { throw new Error('unexpected extraction'); },
    })).rejects.toThrow('aborted');
    for (const file of [previous, archive]) expect.soft(await readFile(file, 'utf8').catch(() => null)).toBe('keep');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('drains a revoked pull on quit, preserves its checkpoint and refuses late writes', async () => {
  await using f = await fixture();
  const { pending } = await f.start();
  await vi.waitFor(async () => expect(await f.store.read(name)).not.toBeNull());
  const saved = await f.store.read(name);
  const close = vi.mocked(onQuit).mock.calls.filter(([key]) => key === 'ollama-model-writes').at(-1)![1];
  await close();
  expect(f.stopped).toEqual([name]);
  expect(await pending).toBeInstanceOf(Error);
  await expect(f.call('delete', name)).rejects.toThrow();
  expect(await f.store.read(name)).toEqual(saved);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  expect(f.deleted).toEqual([]);
});

it('stops work at an account boundary and lets the next user start an independent pull', async () => {
  await using f = await fixture();
  const { pending } = await f.start();
  await vi.waitFor(async () => expect(await f.store.read(name)).not.toBeNull());
  const saved = await f.store.read(name);
  const finish = beginAppSessionBoundary();
  f.change();
  finish();
  expect(await pending).toBeInstanceOf(Error);
  expect(await f.store.read(name)).toEqual(saved);
  await f.pause(other);
  expect(f.stopped).toEqual([name, other]);
  expect(f.deleted).toEqual([]);
});

it('blocks a competing writer until the shared lock is released', async () => {
  await using f = await fixture();
  await using otherService = await fixture();
  const { pending } = await f.start();
  try {
    await expect(otherService.call('delete', other)).rejects.toThrow();
    expect(otherService.deleted).toEqual([]);
  } finally {
    await f.call('abort', 'pause', name);
    await pending;
  }
  await otherService.call('delete', other);
  expect(otherService.deleted).toEqual([other]);
});

it('keeps a preexisting unrelated partial even if the daemon reports its digest', async () => {
  await using f = await fixture();
  f.state.touch = false;
  await f.pause();
  await f.call('discard-paused', name);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  expect(f.deleted).toEqual([]);
});

it('rechecks the writer record before touching a shared file', async () => {
  await using f = await fixture();
  await f.pause();
  const saved = await f.store.read(name);
  const lock = path.join(homedir(), '.cindy-ollama-writer.lock');
  expect(homedir()).toEqual(home);
  f.state.settle = async () => writeFile(lock, JSON.stringify({ pid: process.pid, nonce: 'successor' }));
  await expect(f.call('discard-paused', name)).rejects.toThrow();
  expect(await f.store.read(name)).toEqual(saved);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  expect(await readFile(lock, 'utf8')).toContain('successor');
  expect(f.deleted).toEqual([]);
});

it('fences the shared downloader and late extraction before publishing a runtime', async () => {
  const bytes = Buffer.from('synthetic archive');
  const asset = {
    version: '1.1.1', assetName: 'ollama-darwin.tgz', sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    url: 'https://github.com/ollama/ollama/releases/download/v1.1.1/ollama-darwin.tgz',
  };
  const manifest = path.join(home, 'ollama-runtime', 'current.json');
  for (const revoked of ['download', 'extraction', 'never']) {
    let active = true;
    let extracted = false;
    const task = installOfficialSidecar(home, {
      platform: 'darwin', arch: 'arm64', resolve: async () => asset,
      check: () => { if (!active) throw new Error('revoked'); },
      request: async () => {
        if (revoked === 'download') active = false;
        return { response: new Response(bytes, { headers: { 'content-length': String(bytes.length) } }) };
      },
      extract: async (source, dest) => {
        expect(await readFile(source)).toEqual(bytes);
        extracted = true;
        await mkdir(dest);
        const file = path.join(dest, 'ollama');
        await writeFile(file, 'fixture');
        if (revoked === 'extraction') active = false;
        return file;
      },
    });
    if (revoked === 'never') {
      const result = await task;
      expect(JSON.parse(await readFile(manifest, 'utf8')).binary).toEqual(result.binary);
      expect(await readFile(result.binary, 'utf8')).toBe('fixture');
    } else {
      await expect(task).rejects.toThrow('revoked');
      expect(extracted).toBe(revoked === 'extraction');
      await expect(readFile(manifest)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  }
});

it('accepts the next IPC delete while the previous writer is releasing', async () => {
  await using f = await fixture();
  const next = Promise.withResolvers<unknown>();
  f.state.changed = () => {
    if (f.state.notifications === 1) queueMicrotask(() => queueMicrotask(() => {
      f.call('delete', other).then(next.resolve, next.reject);
    }));
  };
  const both = await Promise.allSettled([f.call('delete', name), next.promise]);
  for (const outcome of both) if (outcome.status === 'rejected') throw outcome.reason;
  expect(f.deleted).toEqual([name, other]);
  expect(f.state.notifications).toBe(2);
});

it.each(['legacy', 'foreign'])('deletes an installed model without consuming its %s checkpoint', async kind => {
  await using f = await fixture();
  if (kind === 'legacy') await f.store.write({ name, status: 'paused', phase: 'paused', done: true }, [digest]);
  else {
    await f.pause();
    f.change();
  }
  const saved = await f.store.read(name);
  f.state.models = [{ name }];
  await expect(f.call('delete', 'fixture')).resolves.toMatchObject({ ok: true });
  expect(f.deleted).toEqual(['fixture']);
  expect(await f.store.read(name)).toEqual(saved);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  await expect(f.call('discard-paused', name)).rejects.toThrow();
});

it('rechecks ownership after confirming an installed model over a legacy checkpoint', async () => {
  await using f = await fixture();
  await f.store.write({ name, status: 'paused', phase: 'paused', done: true }, [digest]);
  f.state.models = [{ name }];
  f.state.probe = url => { if (url === '/api/tags') f.change(); };
  await expect(f.call('delete', name)).rejects.toThrow();
  expect(f.deleted).toEqual([]);
  expect(await f.store.read(name)).not.toBeNull();
});

it('lists installed models after sign-out without exposing or consuming owned downloads', async () => {
  await using f = await fixture();
  await f.pause();
  const saved = await f.store.read(name);
  f.state.models = [{ name: other }];
  f.state.owner = { dataOwnerId: null, generation: 2 };
  expect(await f.call('list')).toMatchObject({ models: [{ name: other }], pulls: [], pausedPull: null });
  await expect(f.call('delete', other)).rejects.toThrow();
  expect(f.deleted).toEqual([]);
  expect(await f.store.read(name)).toEqual(saved);
  f.state.owner = { dataOwnerId: 'first', generation: 3 };
  expect(await f.call('list')).toMatchObject({ pausedPull: { name } });
  await f.pause();
});

it.each(['cancel', 'discard'])('reclaims a growing partial after %s settles', async action => {
  await using f = await fixture();
  const { pending } = await f.start();
  if (action === 'discard') await f.call('abort', 'pause', name);
  f.state.settle = () => writeFile(f.partial, 'final in-flight chunk');
  if (action === 'discard') await f.call('discard-paused', name);
  else await f.call('abort', 'cancel', name);
  expect(await pending).toMatchObject({ stopped: action === 'discard' ? 'pause' : 'cancel' });
  await expect(readFile(f.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await f.store.read(name)).toBeNull();
  expect(f.deleted).toEqual([]);
});

it.each(['finished', 'renamed', 'referenced', 'shared', 'unreadable'])('checks %s layers after settling', async kind => {
  await using f = await fixture();
  const blob = f.partial.replace(/-partial$/, '');
  if (kind !== 'renamed') f.state.onPull = () => writeFile(blob, 'complete');
  await f.pause();
  f.state.settle = async () => {
    if (kind === 'renamed') await rename(f.partial, blob);
    if (kind === 'shared') await f.store.write({ name: other, status: 'paused', phase: 'paused', done: true }, [digest]);
    if (kind === 'referenced' || kind === 'unreadable') {
      const dir = path.join(path.dirname(blob), '..', 'manifests', 'library');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'other'), kind === 'unreadable' ? '{' : JSON.stringify({ layers: [{ digest }] }));
    }
  };
  if (kind === 'unreadable') {
    await expect(f.call('discard-paused', name)).rejects.toThrow();
    expect(await f.store.read(name)).not.toBeNull();
  } else await f.call('discard-paused', name);
  if (kind === 'finished' || kind === 'renamed') await expect(readFile(blob)).rejects.toMatchObject({ code: 'ENOENT' });
  else expect(await readFile(blob, 'utf8')).toBe('complete');
  expect(f.deleted).toEqual([]);
});

it('keeps the checkpoint when the daemon has not settled and rechecks replacement files on retry', async () => {
  await using f = await fixture();
  await f.pause();
  const saved = await f.store.read(name);
  f.state.settle = async () => { throw new Error('still writing'); };
  await expect(f.call('discard-paused', name)).rejects.toThrow('still writing');
  expect(await f.store.read(name)).toEqual(saved);
  expect(await readFile(f.partial, 'utf8')).toBe('synthetic');
  f.state.settle = async () => {
    await writeFile(f.partial + '.new', 'replacement');
    await rename(f.partial + '.new', f.partial);
  };
  await f.call('discard-paused', name);
  expect(await readFile(f.partial, 'utf8')).toBe('replacement');
  expect(f.deleted).toEqual([]);
});

it('reclaims the partial of a download interrupted by an account switch when the original account discards it', async () => {
  await using f = await fixture();
  const { pending } = await f.start();
  await vi.waitFor(async () => expect((await f.store.read(name))?.digests).toEqual([digest]), { timeout: 3000 });
  const finish = beginAppSessionBoundary();
  f.change();
  finish();
  expect(await pending).toBeInstanceOf(Error);
  f.state.owner = { dataOwnerId: 'first', generation: 3 };
  await f.call('discard-paused', name);
  await expect(readFile(f.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await f.store.read(name)).toBeNull();
});

it('keeps the previous partial ownership on the resumed attempt checkpoint so a later account switch can still discard it', async () => {
  await using f = await fixture();
  await f.pause();
  const saved = await f.store.read(name);
  expect(saved?.digests).toEqual([digest]);
  expect(saved?.identity?.partials?.length).toBe(1);
  const gate = Promise.withResolvers<void>();
  f.state.onPull = () => gate.promise;
  const pending = f.call('pull', name).catch(e => e);
  await vi.waitFor(async () => {
    const current = await f.store.read(name);
    expect(current).not.toBeNull();
    expect(current?.identity?.attempt).not.toBe(saved?.identity?.attempt);
  }, { timeout: 3000 });
  expect(await f.store.read(name)).toMatchObject({ digests: [digest] });
  const finish = beginAppSessionBoundary();
  f.change();
  finish();
  gate.resolve();
  expect(await pending).toBeInstanceOf(Error);
  f.state.owner = { dataOwnerId: 'first', generation: 3 };
  await f.call('discard-paused', name);
  await expect(readFile(f.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await f.store.read(name)).toBeNull();
});

it('preserves partial files on pull error for retry and purges all owned chunks on later cancel without touching shared blobs', async () => {
  await using f = await fixture();
  const chunk0 = f.partial + '-0';
  const chunk1 = f.partial + '-1';
  const sharedDigest = 'sha256:' + 'b'.repeat(64);
  const otherPullDigest = 'sha256:' + 'c'.repeat(64);
  const unrelatedDigest = 'sha256:' + 'd'.repeat(64);
  const sharedBlob = path.join(f.root, 'blobs', sharedDigest.replace(':', '-'));
  const otherPullPartial = path.join(f.root, 'blobs', otherPullDigest.replace(':', '-') + '-partial');
  const unrelatedPartial = path.join(f.root, 'blobs', unrelatedDigest.replace(':', '-') + '-partial');
  const manifestDir = path.join(f.root, 'manifests', 'registry.ollama.ai', 'library', 'installed');
  await mkdir(manifestDir, { recursive: true });
  await writeFile(path.join(manifestDir, 'latest'), JSON.stringify({ layers: [{ digest: sharedDigest }] }));
  await writeFile(sharedBlob, 'installed-layer');
  await writeFile(otherPullPartial, 'other-pull-layer');
  await writeFile(unrelatedPartial, 'preexisting-unrelated');
  await f.store.write({ name: other, status: 'paused', phase: 'paused', done: true }, [otherPullDigest]);

  let attempt = 0;
  f.state.streamImpl = async (_model, emit) => {
    attempt++;
    await writeFile(f.partial, 'main-part');
    await writeFile(chunk0, 'chunk-0');
    if (attempt === 2) await writeFile(chunk1, 'chunk-1');
    emit({ status: 'pulling', digest, completed: 5, total: 10 });
    emit({ status: 'pulling', digest: sharedDigest, completed: 5, total: 10 });
    emit({ status: 'pulling', digest: otherPullDigest, completed: 5, total: 10 });
    emit({ status: 'pulling', digest: unrelatedDigest, completed: 5, total: 10 });
    throw new Error('network reset');
  };

  await expect(f.call('pull', name)).rejects.toThrow('network reset');
  expect(await readFile(f.partial, 'utf8')).toBe('main-part');
  expect(await readFile(chunk0, 'utf8')).toBe('chunk-0');
  const afterFirstError = await f.store.read(name);
  expect(afterFirstError?.digests).toEqual([digest, sharedDigest, otherPullDigest, unrelatedDigest]);
  expect(afterFirstError?.completed).toBe(20);
  expect(afterFirstError?.total).toBe(40);
  expect(afterFirstError?.identity?.partials?.length).toBe(2);

  await expect(f.call('pull', name)).rejects.toThrow('network reset');
  expect(await readFile(chunk1, 'utf8')).toBe('chunk-1');
  const afterRetryError = await f.store.read(name);
  expect(afterRetryError?.identity?.partials?.length).toBe(3);

  await f.call('discard-paused', name);
  for (const file of [f.partial, chunk0, chunk1]) {
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(await f.store.read(name)).toBeNull();
  expect(await readFile(sharedBlob, 'utf8')).toBe('installed-layer');
  expect(await readFile(otherPullPartial, 'utf8')).toBe('other-pull-layer');
  expect(await readFile(unrelatedPartial, 'utf8')).toBe('preexisting-unrelated');
  expect(f.deleted).toEqual([]);
});

it('cleans up an errored pull on abort(cancel) after exit while refusing foreign or legacy checkpoints', async () => {
  await using f = await fixture();
  const chunk0 = f.partial + '-0';
  f.state.streamImpl = async (_model, emit) => {
    await writeFile(f.partial, 'main-part');
    await writeFile(chunk0, 'chunk-0');
    emit({ status: 'pulling', digest, completed: 4, total: 10 });
    throw new Error('upstream reset');
  };
  await expect(f.call('pull', name)).rejects.toThrow('upstream reset');

  const firstOwner = f.state.owner;
  f.change();
  await expect(f.call('abort', 'cancel', name)).rejects.toThrow();
  expect(await readFile(f.partial, 'utf8')).toBe('main-part');
  expect(await readFile(chunk0, 'utf8')).toBe('chunk-0');

  f.state.owner = firstOwner;
  expect(await f.call('abort', 'cancel', name)).toEqual({ ok: true });
  await expect(readFile(f.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(chunk0)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await f.store.read(name)).toBeNull();

  await writeFile(f.partial, 'legacy-part');
  await f.store.write({ name, status: 'paused', phase: 'paused', done: true }, [digest]);
  await expect(f.call('abort', 'cancel', name)).rejects.toThrow();
  expect(await readFile(f.partial, 'utf8')).toBe('legacy-part');
  expect(await f.store.read(name)).not.toBeNull();
});

it('cleans up partial files when pull error and cancel race in either order', async () => {
  await using f1 = await fixture();
  const chunkA = f1.partial + '-0';
  const startedA = Promise.withResolvers<void>();
  f1.state.streamImpl = async (_model, emit, signal) => {
    await writeFile(f1.partial, 'race-a-main');
    await writeFile(chunkA, 'race-a-chunk');
    emit({ status: 'pulling', digest, completed: 3, total: 10 });
    startedA.resolve();
    if (!signal!.aborted) await once(signal!, 'abort');
    throw new Error('socket hang up');
  };
  const pullA = f1.call('pull', name).catch(e => e);
  await startedA.promise;
  expect(await f1.call('abort', 'cancel', name)).toEqual({ ok: true });
  expect(await pullA).toMatchObject({ stopped: 'cancel' });
  await expect(readFile(f1.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(chunkA)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await f1.store.read(name)).toBeNull();

  const writeStarted = Promise.withResolvers<void>();
  const releaseWrite = Promise.withResolvers<void>();
  let writes = 0;
  await using f2 = await fixture({
    wrapStore: (raw) => ({
      ...raw,
      write: async (progress, digests, identity, check) => {
        writes++;
        if (writes === 2) {
          writeStarted.resolve();
          await releaseWrite.promise;
        }
        return raw.write(progress, digests, identity, check);
      },
    }),
  });
  const chunkB = f2.partial + '-0';
  f2.state.streamImpl = async (_model, emit) => {
    await writeFile(f2.partial, 'race-b-main');
    await writeFile(chunkB, 'race-b-chunk');
    emit({ status: 'pulling', digest, completed: 6, total: 10 });
    throw new Error('connection reset');
  };
  const pullB = f2.call('pull', name).catch(e => e);
  await writeStarted.promise;
  const cancelB = f2.call('abort', 'cancel', name);
  releaseWrite.resolve();
  expect(await cancelB).toEqual({ ok: true });
  expect(await pullB).toBeInstanceOf(Error);
  await expect(readFile(f2.partial)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(chunkB)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await f2.store.read(name)).toBeNull();
});

it('does not write back a failed pull checkpoint after an account switch', async () => {
  await using f = await fixture();
  const chunk0 = f.partial + '-0';
  f.state.streamImpl = async (_model, emit) => {
    await vi.waitFor(async () => expect(await f.store.read(name)).not.toBeNull());
    await writeFile(f.partial, 'owner-a-main');
    await writeFile(chunk0, 'owner-a-chunk');
    emit({ status: 'pulling', digest, completed: 7, total: 10 });
    f.change();
    throw new Error('network drop');
  };
  await expect(f.call('pull', name)).rejects.toThrow('network drop');
  const saved = await f.store.read(name);
  expect(saved?.digests).toEqual([]);
  expect(saved?.identity?.partials).toEqual([]);
  expect(await readFile(f.partial, 'utf8')).toBe('owner-a-main');
  expect(await readFile(chunk0, 'utf8')).toBe('owner-a-chunk');
});

it('does not turn a completed pull back into a paused record when post-pull registration fails', async () => {
  await using f = await fixture();
  vi.mocked(getCustomProvider).mockResolvedValueOnce({
    id: 'ollama',
    auth: { method: 'api-key' },
    runtimes: {},
  } as never);
  f.state.streamImpl = async (_model, emit) => {
    await writeFile(f.partial, 'done-part');
    emit({ status: 'pulling', digest, completed: 10, total: 10 });
  };
  await expect(f.call('pull', name)).rejects.toThrow('managed provider id conflict');
  expect(await f.store.read(name)).toBeNull();
});

it('logs only the checkpoint save stage and a controlled code when saving an errored pull fails', async () => {
  await using f = await fixture({
    wrapStore: raw => {
      let writes = 0;
      return {
        ...raw,
        write: async (...args) => {
          writes += 1;
          if (writes === 1) return raw.write(...args);
          const cause = Object.assign(new Error("permission denied, mkdir '/Users/private/secret'\nraw detail"), { code: 'EACCES' });
          throw new Error('checkpoint save failed at /Users/private/secret', { cause });
        },
      };
    },
  });
  logMocks.warn.mockClear();
  f.state.streamImpl = async (_model, emit) => {
    await writeFile(f.partial, 'errored-part');
    emit({ status: 'pulling', digest, completed: 4, total: 10 });
    throw new Error('network down at /Users/private/secret');
  };
  await expect(f.call('pull', name)).rejects.toThrow('network down at /Users/private/secret');
  expect(logMocks.warn).toHaveBeenCalledWith('checkpoint save failed after pull failed', {
    name,
    stage: 'save_paused_pull',
    code: 'EACCES',
  });
  const logged = JSON.stringify(logMocks.warn.mock.calls);
  expect(logged).not.toContain('/Users/private/secret');
  expect(logged).not.toContain('permission denied');
  expect(logged).not.toContain('checkpoint save failed at');
});
