import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsMocks = vi.hoisted(() => ({ statfs: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  statfs: fsMocks.statfs,
}));

import { createDownloader } from '../../downloader/service.js';
import type { LlamaCppDownloadPorts } from '../llamaCppDownloads.js';
import {
  createLlamaCppService,
  getManagedLlamaCppService,
  managedModelId,
} from '../llamaCppService.js';

const input = { repo: 'owner/repo', file: 'model.gguf' };
const otherInput = { repo: 'owner/other', file: 'model.gguf' };
const weights = Buffer.alloc(256 * 1024, 'GGUF');
const digest = createHash('sha256').update(weights).digest('hex');
const PREFIX_BYTES = 100 * 1024;
const RESERVED_BYTES = 512 * 1024 * 1024;
const ENDED_PID = 4_000_001;
const RUNNING_PID = 4_000_002;
const FOREIGN_PID = 4_000_003;

let userData: string;
let runtime: string;
beforeEach(async () => {
  userData = await mkdtemp(path.join(os.tmpdir(), 'cindy-llamacpp-recovery-'));
  runtime = path.join(userData, 'llamacpp-runtime');
  fsMocks.statfs.mockResolvedValue({ bavail: 1024 * 1024, bsize: 1024 * 1024 });
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === ENDED_PID) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (pid === FOREIGN_PID) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(userData, { recursive: true, force: true });
});

async function savedPrefixes(root = runtime): Promise<number[]> {
  const names = await readdir(root, { recursive: true }).catch(() => []);
  const parts = names.filter((name) => name.endsWith('.part'));
  return Promise.all(parts.map(async (name) => (await stat(path.join(root, name))).size));
}

async function stagingDirectories(root = runtime): Promise<string[]> {
  const names = await readdir(root).catch(() => []);
  return names.filter((name) => name.startsWith('model-download-'));
}

function modelHost(files = [input.file]) {
  const state = {
    online: true,
    interrupt: undefined as string | undefined,
    revision: 'a'.repeat(40),
    requests: [] as string[],
  };
  const transfer = createDownloader();
  const ports: LlamaCppDownloadPorts = {
    transfer: (options) =>
      transfer({ ...options, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }),
    fetch: async (url, init) => {
      if (!state.online) throw new TypeError('network offline');
      if (String(url).includes('/api/models/'))
        return Response.json({
          sha: state.revision,
          siblings: files.map((rfilename) => ({
            rfilename,
            lfs: { size: weights.length, sha256: digest },
          })),
        });
      const file = path.basename(new URL(String(url)).pathname);
      const range = new Headers(init?.headers).get('range');
      state.requests.push(`${file} ${range ?? 'full'}`);
      const offset = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0);
      const headers = {
        'accept-ranges': 'bytes',
        'content-length': String(weights.length - offset),
        ...(range
          ? { 'content-range': `bytes ${offset}-${weights.length - 1}/${weights.length}` }
          : {}),
      };
      if (state.interrupt !== file)
        return new Response(new Uint8Array(weights.subarray(offset)), {
          status: range ? 206 : 200,
          headers,
        });
      let sent = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array(weights.subarray(0, PREFIX_BYTES)));
              return;
            }
            state.online = false;
            controller.error(new TypeError('connection lost'));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { headers });
    },
  };
  return { state, ports };
}

async function interruptedDownload(files = [input.file], interrupt = input.file) {
  const host = modelHost(files);
  host.state.interrupt = interrupt;
  await expect(
    createLlamaCppService(userData).download({ ...input, file: files[0]! }, host.ports),
  ).rejects.toThrow('DOWNLOAD_NETWORK');
  expect(await savedPrefixes(), 'bytes saved before the outage').toEqual([PREFIX_BYTES]);
  const [name] = await stagingDirectories();
  host.state.online = true;
  host.state.interrupt = undefined;
  return { ...host, directory: path.join(runtime, name!) };
}

async function stalledDownload(root = userData) {
  const service = createLlamaCppService(root);
  const { ports } = modelHost();
  const stalled: LlamaCppDownloadPorts = {
    ...ports,
    fetch: async (url, init) =>
      String(url).includes('/api/models/')
        ? ports.fetch(url, init)
        : new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(weights.subarray(0, PREFIX_BYTES)));
                init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), {
                  once: true,
                });
              },
            }),
            {
              headers: {
                'accept-ranges': 'bytes',
                'content-length': String(weights.length),
              },
            },
          ),
  };
  const settled = service.download(input, stalled).catch((error: Error) => error.name);
  const staged = path.join(root, 'llamacpp-runtime');
  await vi.waitFor(async () => {
    expect(await savedPrefixes(staged)).toEqual([PREFIX_BYTES]);
    const names = await readdir(staged, { recursive: true });
    expect(names.some((name) => name.endsWith('model.gguf.meta.json'))).toBe(true);
  });
  return {
    async cancel() {
      service.cancel();
      expect(await settled).toBe('AbortError');
    },
  };
}

async function killedDownload(owner: string | null) {
  const source = await mkdtemp(path.join(os.tmpdir(), 'cindy-llamacpp-killed-'));
  try {
    const download = await stalledDownload(source);
    await cp(path.join(source, 'llamacpp-runtime'), runtime, { recursive: true });
    await download.cancel();
  } finally {
    await rm(source, { recursive: true, force: true });
  }
  const lock = path.join(runtime, 'server-start.lock');
  await writeFile(lock, JSON.stringify({ pid: ENDED_PID, startedAt: 1, nonce: 'killed' }));
  const expired = new Date(Date.now() - 60_000);
  await utimes(lock, expired, expired);
  const [name] = await stagingDirectories();
  const ownerFile = path.join(runtime, name!, 'owner.json');
  if (owner === null) await rm(ownerFile, { force: true });
  else await writeFile(ownerFile, owner);
  return name!;
}

const ownedBy = (pid: number) => JSON.stringify({ version: 1, pid });

async function expectInstalledModel(file = input.file, files = [file]) {
  const directory = path.join(runtime, 'models', managedModelId(input.repo, file));
  expect((await readdir(directory)).sort()).toEqual([...files, 'model.json'].sort());
  for (const name of files) expect(await readFile(path.join(directory, name))).toEqual(weights);
}

describe('managed llama.cpp interrupted model downloads', () => {
  it('continues from the saved prefix after an outage exhausts retries and the app restarts', async () => {
    const { state, ports } = await interruptedDownload();
    const restarted = createLlamaCppService(userData);
    await restarted.reclaimStaging();
    await restarted.download(input, ports);
    expect(state.requests).toEqual(['model.gguf full', `model.gguf bytes=${PREFIX_BYTES}-`]);
    await expectInstalledModel();
    expect(await stagingDirectories()).toEqual([]);
  });

  it('keeps finished shards and the interrupted shard for the next attempt', async () => {
    const files = ['big-00001-of-00002.gguf', 'big-00002-of-00002.gguf'];
    const { state, ports } = await interruptedDownload(files, files[1]);
    await createLlamaCppService(userData).download({ ...input, file: files[0]! }, ports);
    expect(state.requests).toEqual([
      `${files[0]} full`,
      `${files[1]} full`,
      `${files[1]} bytes=${PREFIX_BYTES}-`,
    ]);
    await expectInstalledModel(files[0], files);
    expect(await stagingDirectories()).toEqual([]);
  });

  it('keeps an interrupted download while another model is downloaded', async () => {
    const { ports, state } = await interruptedDownload();
    await createLlamaCppService(userData).download(otherInput, ports);
    expect(await savedPrefixes()).toEqual([PREFIX_BYTES]);
    await createLlamaCppService(userData).download(input, ports);
    expect(state.requests.at(-1)).toBe(`model.gguf bytes=${PREFIX_BYTES}-`);
    expect(await stagingDirectories()).toEqual([]);
  });

  it('counts saved bytes as occupied space and keeps them when the disk is still too full', async () => {
    const { state, ports } = await interruptedDownload();
    const remaining = weights.length - PREFIX_BYTES;
    fsMocks.statfs.mockResolvedValueOnce({ bavail: RESERVED_BYTES + remaining - 1, bsize: 1 });
    await expect(createLlamaCppService(userData).download(input, ports)).rejects.toThrow(
      'DISK_SPACE',
    );
    expect(await savedPrefixes()).toEqual([PREFIX_BYTES]);
    fsMocks.statfs.mockResolvedValueOnce({ bavail: RESERVED_BYTES + remaining, bsize: 1 });
    await createLlamaCppService(userData).download(input, ports);
    expect(state.requests.at(-1)).toBe(`model.gguf bytes=${PREFIX_BYTES}-`);
    await expectInstalledModel();
  });

  it.each(['repo', 'revision', 'size', 'sha256', 'corrupt checkpoint', 'corrupt part record'])(
    'discards the saved prefix and starts over when %s does not match',
    async (mismatch) => {
      const { state, ports, directory } = await interruptedDownload();
      const file = path.join(directory, 'checkpoint.json');
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (mismatch === 'repo') saved.repo = 'owner/renamed';
      if (mismatch === 'revision') state.revision = 'b'.repeat(40);
      if (mismatch === 'size') saved.files[0].size += 1;
      if (mismatch === 'sha256') saved.files[0].sha256 = 'c'.repeat(64);
      await writeFile(file, mismatch === 'corrupt checkpoint' ? '{' : JSON.stringify(saved));
      if (mismatch === 'corrupt part record')
        await writeFile(path.join(directory, 'model.gguf.meta.json'), '{');
      await createLlamaCppService(userData).download(input, ports);
      expect(state.requests).toEqual(['model.gguf full', 'model.gguf full']);
      await expectInstalledModel();
      expect(await stagingDirectories()).toEqual([]);
    },
  );
});

describe('managed llama.cpp staging left by a killed process', () => {
  it('is reclaimed when the managed service is first created', async () => {
    await killedDownload(ownedBy(ENDED_PID));
    getManagedLlamaCppService(userData);
    await vi.waitFor(async () => expect(await stagingDirectories()).toEqual([]));
  });

  it.each([input, otherInput])('is reclaimed by the next download of $repo', async (next) => {
    await killedDownload(ownedBy(ENDED_PID));
    const { ports } = modelHost();
    const service = createLlamaCppService(userData);
    await service.download(next, ports);
    expect((await service.snapshot()).models).toHaveLength(1);
    expect(await stagingDirectories()).toEqual([]);
  });

  it.each([
    ['a running process', ownedBy(RUNNING_PID)],
    ['a process that cannot be inspected', ownedBy(FOREIGN_PID)],
    ['an unreadable owner', '{'],
    ['an invalid process id', ownedBy(-1)],
    ['no owner record', null],
  ])('is preserved when it may belong to %s', async (_label, owner) => {
    const name = await killedDownload(owner);
    const service = createLlamaCppService(userData);
    await service.reclaimStaging();
    expect(await stagingDirectories()).toEqual([name]);
    const { state, ports } = modelHost();
    await service.download(input, ports);
    expect(state.requests).toEqual(['model.gguf full']);
    expect(await stagingDirectories()).toEqual([name]);
    expect(await savedPrefixes()).toEqual([PREFIX_BYTES]);
  });

  it('is never reclaimed while another service holds the download lock', async () => {
    const download = await stalledDownload();
    const [name] = await stagingDirectories();
    const ownerFile = path.join(runtime, name!, 'owner.json');
    expect(JSON.parse(await readFile(ownerFile, 'utf8'))).toEqual({ version: 1, pid: process.pid });
    await writeFile(ownerFile, ownedBy(ENDED_PID));
    const expired = new Date(Date.now() - 60_000);
    await utimes(path.join(runtime, 'server-start.lock'), expired, expired);
    const reclaiming = createLlamaCppService(userData).reclaimStaging();
    const lockProbes = () =>
      vi.mocked(process.kill).mock.calls.filter(([pid]) => pid === process.pid).length;
    await vi.waitFor(() => expect(lockProbes()).toBeGreaterThan(1));
    expect(await savedPrefixes()).toEqual([PREFIX_BYTES]);
    await download.cancel();
    await reclaiming;
    expect(await stagingDirectories()).toEqual([]);
  });
});
