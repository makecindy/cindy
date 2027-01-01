import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  allowedDownloadUrl,
  downloadLlamaCppAsset as transferAsset,
  isCompatibleCudaVersion,
  pickLlamaCppRelease,
  resolveLlamaCppRelease,
  selectGgufShards,
  resolveHfRepository as resolveRepository,
} from '../llamaCppDownloads.js';
import { validLlamaCppFile, validLlamaCppRepo } from '../../../shared/llamaCpp.js';

import { createDownloader } from '../../downloader/service.js';
const ports = { fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, init), transfer: createDownloader() };
function downloadLlamaCppAsset(...args: [Parameters<typeof transferAsset>[0], string, 'hf' | 'github', AbortSignal,
  Parameters<typeof transferAsset>[4], boolean?, Parameters<typeof transferAsset>[6]?]) {
  const [asset, file, source, signal, progress, resume, events] = args;
  return transferAsset(asset, file, source, signal, progress, resume, events, ports);
}

const metadataWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async (original) => {
  const logger = await original<typeof import('../../logger.js')>();
  return {
    ...logger,
    createLogger: (scope: string) => ({
      ...logger.createLogger(scope),
      ...(scope === 'llamacpp-download' ? { warn: metadataWarn } : {}),
    }),
  };
});

const fsMocks = vi.hoisted(() => ({ stat: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  stat: fsMocks.stat,
}));
beforeEach(async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  fsMocks.stat.mockImplementation(fs.stat);
});
afterEach(() => vi.unstubAllGlobals());

const bytes = Buffer.from('GGUF resumed download');
const asset = {
  url: 'https://huggingface.co/owner/repo/resolve/main/model.gguf',
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
};
const noRetry = { retry: { maxAttempts: 1 } };
async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'cindy-llamacpp-download-'));
}
function stallingAfterPrefix(signal: AbortSignal) {
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(bytes.subarray(0, 5)));
        signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
      },
    }),
    { headers: { 'content-length': String(bytes.length), 'accept-ranges': 'bytes' } },
  );
}
async function pausedAfterPrefix(dest: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => stallingAfterPrefix(init.signal!)),
  );
  const controller = new AbortController();
  const running = downloadLlamaCppAsset(asset, dest, 'hf', controller.signal, () => {}, true);
  const settled = running.catch((error) => error);
  await vi.waitFor(async () =>
    expect(await readFile(`${dest}.part`)).toEqual(bytes.subarray(0, 5)),
  );
  controller.abort('DOWNLOAD_PAUSED');
  expect((await settled).name).toBe('AbortError');
}

describe('managed llama.cpp downloads', () => {
  it.each([true, false])(
    'pauses, keeps the prefix and continues from it (server honors Range: %s)',
    async (honorsRange) => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      try {
        await pausedAfterPrefix(dest);
        expect((await readdir(dir)).sort()).toEqual(['model.gguf.meta.json', 'model.gguf.part']);
        const seen: number[] = [];
        const fetchMock = vi.fn(async (_url, init) => {
          expect(init.headers.Range).toBe('bytes=5-');
          return honorsRange
            ? new Response(bytes.subarray(5), {
                status: 206,
                headers: { 'content-range': `bytes 5-${bytes.length - 1}/${bytes.length}` },
              })
            : new Response(bytes);
        });
        vi.stubGlobal('fetch', fetchMock);
        await downloadLlamaCppAsset(
          asset,
          dest,
          'hf',
          new AbortController().signal,
          (n) => seen.push(n),
          true,
        );
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(seen[0]).toBe(honorsRange ? 5 : 0);
        expect(await readFile(dest)).toEqual(bytes);
        expect(await readdir(dir)).toEqual(['model.gguf']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  it('removes partial bytes on cancel and when the server returns the wrong range', async () => {
    const dir = await tempDir();
    const dest = path.join(dir, 'model.gguf');
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => stallingAfterPrefix(init.signal!)),
      );
      const controller = new AbortController();
      const running = downloadLlamaCppAsset(asset, dest, 'hf', controller.signal, () => {}, true);
      const settled = running.catch((error) => error);
      await vi.waitFor(async () => expect(await readFile(`${dest}.part`)).toHaveLength(5));
      controller.abort();
      expect((await settled).name).toBe('AbortError');
      expect(await readdir(dir)).toEqual([]);

      await pausedAfterPrefix(dest);
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(bytes.subarray(5), {
              status: 206,
              headers: { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` },
            }),
        ),
      );
      await expect(
        downloadLlamaCppAsset(
          asset,
          dest,
          'hf',
          new AbortController().signal,
          () => {},
          true,
          noRetry,
        ),
      ).rejects.toThrow('DOWNLOAD_FAILED');
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.each(['EACCES', 'EPERM', 'EIO'])(
    'retains a paused prefix when stat fails with %s',
    async (code) => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      try {
        await writeFile(`${dest}.part`, bytes.subarray(0, 5));
        fsMocks.stat.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        await expect(
          downloadLlamaCppAsset(asset, dest, 'hf', new AbortController().signal, () => {}, true),
        ).rejects.toThrow('DOWNLOAD_RESUME_READ_FAILED');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await readFile(`${dest}.part`)).toEqual(bytes.subarray(0, 5));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  it('fails and frees the partial file when the disk fills up while resuming', async () => {
    const dir = await tempDir();
    const dest = path.join(dir, 'model.gguf');
    try {
      await pausedAfterPrefix(dest);
      const nodeFs = await import('node:fs');
      const open = nodeFs.default.promises.open;
      const diskFull = Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      vi.spyOn(nodeFs.default.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...(args as Parameters<typeof open>));
        handle.writeFile = vi.fn(async () => Promise.reject(diskFull)) as never;
        return handle;
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(bytes.subarray(5), {
              status: 206,
              headers: { 'content-range': `bytes 5-${bytes.length - 1}/${bytes.length}` },
            }),
        ),
      );
      await expect(
        downloadLlamaCppAsset(
          asset,
          dest,
          'hf',
          new AbortController().signal,
          () => {},
          true,
          noRetry,
        ),
      ).rejects.toThrow('DOWNLOAD_FAILED');
      expect(await readdir(dir)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'retains a paused prefix that cannot be read back for verification',
    async () => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      try {
        await pausedAfterPrefix(dest);
        await chmod(`${dest}.part`, 0o200);
        vi.stubGlobal(
          'fetch',
          vi.fn(
            async () =>
              new Response(bytes.subarray(5), {
                status: 206,
                headers: { 'content-range': `bytes 5-${bytes.length - 1}/${bytes.length}` },
              }),
          ),
        );
        await expect(
          downloadLlamaCppAsset(
            asset,
            dest,
            'hf',
            new AbortController().signal,
            () => {},
            true,
            noRetry,
          ),
        ).rejects.toThrow('DOWNLOAD_RESUME_READ_FAILED');
        await chmod(`${dest}.part`, 0o600);
        expect(await readFile(`${dest}.part`)).toEqual(bytes.subarray(0, 5));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  it('rejects paths, shell arguments, untrusted hosts and credential-bearing URLs', () => {
    for (const file of [
      'MMPROJ-F16.gguf',
      'sub/mtp-model.gguf',
      'DFlash_model.gguf',
      'mmproj.gguf',
    ])
      expect(validLlamaCppFile(file)).toBe(false);
    for (const repo of ['../model', 'owner/../../foo', 'https://huggingface.co/a/b', '-hf a/b'])
      expect(validLlamaCppRepo(repo)).toBe(false);
    for (const file of ['../model.gguf', '/tmp/a.gguf', 'x\\a.gguf', 'a\n.gguf', 'mmproj-F16.gguf'])
      expect(validLlamaCppFile(file)).toBe(false);
    expect(validLlamaCppRepo('Qwen/Qwen3-GGUF')).toBe(true);
    expect(validLlamaCppFile('Q4/model-00001-of-00002.gguf')).toBe(true);
    for (const url of [
      'http://huggingface.co/a',
      'https://huggingface.co.evil.test/a',
      'https://user:pass@huggingface.co/a',
      'https://127.0.0.1/a',
    ])
      expect(allowedDownloadUrl(url, 'hf')).toBe(false);
    expect(
      allowedDownloadUrl(
        'https://github.com/evil/llama.cpp/releases/download/b1/llama-bin.zip',
        'github',
      ),
    ).toBe(false);
  });
  it('selects a platform build with a published checksum, skipping metadata-only releases', () => {
    const releases = [
      { tag_name: 'v0.5.0', assets: [] },
      {
        tag_name: 'b11177',
        assets: ['macos-arm64.tar.gz', 'win-cpu-x64.zip'].map((suffix) => ({
          name: `llama-b11177-bin-${suffix}`,
          browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/b11177/llama-b11177-bin-${suffix}`,
          digest: `sha256:${'a'.repeat(64)}`,
          size: 10,
        })),
      },
    ];
    expect(pickLlamaCppRelease(releases, 'darwin', 'arm64').version).toBe('b11177');
    expect(pickLlamaCppRelease(releases, 'win32', 'x64').name).toContain('win-cpu');
    expect(() => pickLlamaCppRelease(releases, 'linux', 's390x')).toThrow('UNSUPPORTED');
    releases[1]!.assets[0]!.digest = '';
    expect(() => pickLlamaCppRelease(releases, 'darwin', 'arm64')).toThrow('RELEASE_UNAVAILABLE');
  });
  it('allows cudart companion URLs on ggml-org/llama.cpp while rejecting traversal and non-llama names', () => {
    expect(
      allowedDownloadUrl(
        'https://github.com/ggml-org/llama.cpp/releases/download/b13171/cudart-llama-bin-win-cuda-13.5-arm64.zip',
        'github',
      ),
    ).toBe(true);
    expect(
      allowedDownloadUrl(
        'https://github.com/ggml-org/llama.cpp/releases/download/b13171/cudart-llama-b13171-bin-win-cuda-13.5-arm64.zip',
        'github',
      ),
    ).toBe(true);
    expect(
      allowedDownloadUrl(
        'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-..zip',
        'github',
      ),
    ).toBe(false);
    expect(
      allowedDownloadUrl(
        'https://github.com/ggml-org/llama.cpp/releases/download/b13171/other-bin.zip',
        'github',
      ),
    ).toBe(false);
  });
  it('checks CUDA driver compatibility across major and minor versions', () => {
    expect(isCompatibleCudaVersion({ major: 13, minor: 4 }, { major: 13, minor: 5 })).toBe(true);
    expect(isCompatibleCudaVersion({ major: 13, minor: 5 }, { major: 13, minor: 5 })).toBe(true);
    expect(isCompatibleCudaVersion({ major: 13, minor: 4 }, { major: 12, minor: 4 })).toBe(true);
    expect(isCompatibleCudaVersion({ major: 12, minor: 0 }, { major: 12, minor: 4 })).toBe(true);
    expect(isCompatibleCudaVersion({ major: 12, minor: 6 }, { major: 13, minor: 5 })).toBe(false);
    expect(isCompatibleCudaVersion({ major: 10, minor: 1 }, { major: 10, minor: 2 })).toBe(false);
    expect(isCompatibleCudaVersion({ major: 0, minor: 0 }, { major: 13, minor: 5 })).toBe(false);
  });
  it('selects Windows ARM64 CUDA with cudart, falls back to Vulkan then CPU, and keeps other targets unchanged', () => {
    const githubAsset = (tag: string, name: string, size: number) => ({
      name,
      browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${name}`,
      digest: `sha256:${'b'.repeat(64)}`,
      size,
    });
    const fullRelease = (tag: string) => ({
      tag_name: tag,
      assets: [
        githubAsset(tag, `llama-${tag}-bin-win-cuda-13.5-arm64.zip`, 223_212_747),
        githubAsset(tag, 'cudart-llama-bin-win-cuda-13.5-arm64.zip', 278_821_062),
        githubAsset(tag, `llama-${tag}-bin-win-vulkan-arm64.zip`, 26_506_542),
        githubAsset(tag, `llama-${tag}-bin-win-cpu-arm64.zip`, 13_681_975),
        githubAsset(tag, `llama-${tag}-bin-win-cuda-13.5-x64.zip`, 236_039_904),
        githubAsset(tag, 'cudart-llama-bin-win-cuda-13.5-x64.zip', 426_314_199),
        githubAsset(tag, `llama-${tag}-bin-win-vulkan-x64.zip`, 39_010_051),
        githubAsset(tag, `llama-${tag}-bin-win-cpu-x64.zip`, 25_741_203),
      ],
    });
    const cudaPick = pickLlamaCppRelease([fullRelease('b13171')], 'win32', 'arm64', {
      cuda: { major: 13, minor: 4 },
      vulkan: true,
    });
    expect(cudaPick).toMatchObject({
      version: 'b13171',
      name: 'llama-b13171-bin-win-cuda-13.5-arm64.zip',
      backend: 'cuda',
      companions: [
        expect.objectContaining({
          name: 'cudart-llama-bin-win-cuda-13.5-arm64.zip',
          size: 278_821_062,
        }),
      ],
    });

    const olderDriverPick = pickLlamaCppRelease([fullRelease('b13171')], 'win32', 'arm64', {
      cuda: { major: 12, minor: 6 },
      vulkan: true,
    });
    expect(olderDriverPick).toMatchObject({
      version: 'b13171',
      name: 'llama-b13171-bin-win-vulkan-arm64.zip',
      backend: 'vulkan',
    });
    expect(olderDriverPick.companions).toBeUndefined();

    const missingCudartRelease = {
      tag_name: 'b13171',
      assets: [
        githubAsset('b13171', 'llama-b13171-bin-win-cuda-13.5-arm64.zip', 223_212_747),
        githubAsset('b13171', 'llama-b13171-bin-win-vulkan-arm64.zip', 26_506_542),
        githubAsset('b13171', 'llama-b13171-bin-win-cpu-arm64.zip', 13_681_975),
      ],
    };
    expect(
      pickLlamaCppRelease([missingCudartRelease], 'win32', 'arm64', {
        cuda: { major: 13, minor: 4 },
        vulkan: true,
      }),
    ).toMatchObject({ name: 'llama-b13171-bin-win-vulkan-arm64.zip', backend: 'vulkan' });

    expect(
      pickLlamaCppRelease([fullRelease('b13171')], 'win32', 'arm64', {
        cuda: null,
        vulkan: true,
      }),
    ).toMatchObject({ name: 'llama-b13171-bin-win-vulkan-arm64.zip', backend: 'vulkan' });

    expect(
      pickLlamaCppRelease([fullRelease('b13171')], 'win32', 'arm64', {
        cuda: null,
        vulkan: false,
      }),
    ).toMatchObject({ name: 'llama-b13171-bin-win-cpu-arm64.zip', backend: 'cpu' });

    const partialNewest = {
      tag_name: 'b13172',
      assets: [githubAsset('b13172', 'llama-b13172-bin-win-cpu-arm64.zip', 13_681_975)],
    };
    expect(
      pickLlamaCppRelease([partialNewest, fullRelease('b13171')], 'win32', 'arm64', {
        cuda: { major: 13, minor: 4 },
        vulkan: true,
      }),
    ).toMatchObject({
      version: 'b13171',
      name: 'llama-b13171-bin-win-cuda-13.5-arm64.zip',
      backend: 'cuda',
    });

    expect(
      pickLlamaCppRelease([partialNewest], 'win32', 'arm64', {
        cuda: { major: 13, minor: 4 },
        vulkan: true,
      }),
    ).toMatchObject({
      version: 'b13172',
      name: 'llama-b13172-bin-win-cpu-arm64.zip',
      backend: 'cpu',
    });

    const multiCuda = {
      tag_name: 'b13175',
      assets: [
        githubAsset('b13175', 'llama-b13175-bin-win-cuda-12.4-arm64.zip', 200_000_000),
        githubAsset('b13175', 'cudart-llama-bin-win-cuda-12.4-arm64.zip', 250_000_000),
        githubAsset('b13175', 'llama-b13175-bin-win-cuda-13.5-arm64.zip', 223_212_747),
        githubAsset('b13175', 'cudart-llama-bin-win-cuda-13.5-arm64.zip', 278_821_062),
      ],
    };
    expect(
      pickLlamaCppRelease([multiCuda], 'win32', 'arm64', {
        cuda: { major: 13, minor: 4 },
        vulkan: true,
      }).name,
    ).toBe('llama-b13175-bin-win-cuda-13.5-arm64.zip');
    expect(
      pickLlamaCppRelease([multiCuda], 'win32', 'arm64', {
        cuda: { major: 12, minor: 6 },
        vulkan: true,
      }).name,
    ).toBe('llama-b13175-bin-win-cuda-12.4-arm64.zip');

    expect(
      pickLlamaCppRelease([fullRelease('b13171')], 'win32', 'x64', {
        cuda: { major: 13, minor: 4 },
        vulkan: true,
      }).name,
    ).toBe('llama-b13171-bin-win-cpu-x64.zip');
  });
  it('resolves Windows ARM64 GPU releases via probeAcceleration and falls back to CPU on probe failure', async () => {
    const payload = [
      {
        tag_name: 'b13171',
        assets: [
          {
            name: 'llama-b13171-bin-win-cuda-13.5-arm64.zip',
            browser_download_url:
              'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cuda-13.5-arm64.zip',
            digest: `sha256:${'c'.repeat(64)}`,
            size: 200,
          },
          {
            name: 'cudart-llama-bin-win-cuda-13.5-arm64.zip',
            browser_download_url:
              'https://github.com/ggml-org/llama.cpp/releases/download/b13171/cudart-llama-bin-win-cuda-13.5-arm64.zip',
            digest: `sha256:${'d'.repeat(64)}`,
            size: 300,
          },
          {
            name: 'llama-b13171-bin-win-cpu-arm64.zip',
            browser_download_url:
              'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cpu-arm64.zip',
            digest: `sha256:${'e'.repeat(64)}`,
            size: 100,
          },
          {
            name: 'llama-b13171-bin-win-cpu-x64.zip',
            browser_download_url:
              'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cpu-x64.zip',
            digest: `sha256:${'f'.repeat(64)}`,
            size: 120,
          },
        ],
      },
    ];
    const fetchMock = vi.fn(async () => Response.json(payload));
    const probeOk = vi.fn(async () => ({ cuda: { major: 13, minor: 4 }, vulkan: true }));
    const resolved = await resolveLlamaCppRelease(
      new AbortController().signal,
      { ...ports, fetch: fetchMock, probeAcceleration: probeOk },
      { platform: 'win32', arch: 'arm64' },
    );
    expect(probeOk).toHaveBeenCalledOnce();
    expect(resolved.name).toBe('llama-b13171-bin-win-cuda-13.5-arm64.zip');
    expect(resolved.companions?.[0]?.name).toBe('cudart-llama-bin-win-cuda-13.5-arm64.zip');

    const probeFail = vi.fn(async () => {
      throw new Error('probe failed');
    });
    const fallback = await resolveLlamaCppRelease(
      new AbortController().signal,
      { ...ports, fetch: fetchMock, probeAcceleration: probeFail },
      { platform: 'win32', arch: 'arm64' },
    );
    expect(fallback.name).toBe('llama-b13171-bin-win-cpu-arm64.zip');
    expect(fallback.backend).toBe('cpu');

    const probeUnused = vi.fn(async () => ({ cuda: { major: 13, minor: 4 }, vulkan: true }));
    const x64 = await resolveLlamaCppRelease(
      new AbortController().signal,
      { ...ports, fetch: fetchMock, probeAcceleration: probeUnused },
      { platform: 'win32', arch: 'x64' },
    );
    expect(probeUnused).not.toHaveBeenCalled();
    expect(x64.name).toBe('llama-b13171-bin-win-cpu-x64.zip');
  });
  it('downloads every shard and rejects an incomplete set before downloading anything', () => {
    const files = [1, 2].map((n) => ({
      name: `Q4/model-0000${n}-of-00002.gguf`,
      size: 10,
      sha256: 'a'.repeat(64),
    }));
    expect(selectGgufShards(files, files[1]!.name)).toEqual(files);
    expect(() => selectGgufShards(files.slice(0, 1), files[0]!.name)).toThrow('MODEL_INCOMPLETE');
  });
  it('pins downloads to the repository revision and only exposes hashed GGUF weights', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          sha: 'b'.repeat(40),
          siblings: [
            { rfilename: 'a.gguf', lfs: { size: 4, sha256: 'a'.repeat(64) } },
            { rfilename: 'unsafe.gguf' },
            { rfilename: '../bad.gguf', lfs: { size: 4, sha256: 'a'.repeat(64) } },
          ],
        }),
      ),
    );
    const result = await resolveRepository('owner/repo', new AbortController().signal, ports);
    expect(result.revision).toBe('b'.repeat(40));
    expect(result.files.map((f) => f.name)).toEqual(['a.gguf']);
  });
  it('logs only a throttled diagnostic for malformed repository JSON', async () => {
    vi.useFakeTimers();
    metadataWarn.mockClear();
    try {
      const fetchMock = vi.fn<typeof fetch>(async () => new Response('private response'));
      const lookup = () => resolveRepository('owner/repo', new AbortController().signal, { ...ports, fetch: fetchMock });
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(lookup()).rejects.toThrow('MODEL_NOT_FOUND');
      expect(metadataWarn).not.toHaveBeenCalled();
      await expect(lookup()).rejects.toThrow('MODEL_NOT_FOUND');
      await expect(lookup()).rejects.toThrow('MODEL_NOT_FOUND');
      expect(metadataWarn.mock.calls).toEqual([['HF_METADATA_INVALID_JSON']]);
      vi.advanceTimersByTime(60_000);
      await expect(lookup()).rejects.toThrow('MODEL_NOT_FOUND');
      expect(metadataWarn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('classifies repository metadata failures without exposing the raw transport error', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(
      resolveRepository('owner/repo', new AbortController().signal, { ...ports, fetch: fetchMock }),
    ).rejects.toThrow('DOWNLOAD_NETWORK');
    fetchMock.mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'));
    await expect(
      resolveRepository('owner/repo', new AbortController().signal, { ...ports, fetch: fetchMock }),
    ).rejects.toThrow('DOWNLOAD_TIMEOUT');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(
      resolveRepository('owner/repo', new AbortController().signal, { ...ports, fetch: fetchMock }),
    ).rejects.toThrow('DOWNLOAD_FORBIDDEN');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(
      resolveRepository('owner/repo', new AbortController().signal, { ...ports, fetch: fetchMock }),
    ).rejects.toThrow('MODEL_NOT_FOUND');
  });
  it('keeps caller cancellation as an abort instead of a network failure', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      controller.abort();
      throw new DOMException('cancelled', 'AbortError');
    });
    await expect(
      resolveRepository('owner/repo', controller.signal, { ...ports, fetch: fetchMock }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('keeps caller admission failures from the repository fetch unchanged', async () => {
    const refusal = Object.assign(new Error('[PRECONDITION_FAILED] Profile ownership changed'), {
      code: 'PRECONDITION_FAILED',
    });
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValueOnce(refusal);
    await expect(
      resolveRepository('owner/repo', new AbortController().signal, { ...ports, fetch: fetchMock }),
    ).rejects.toBe(refusal);
  });
  it.each([
    [401, 'DOWNLOAD_FORBIDDEN'],
    [403, 'DOWNLOAD_FORBIDDEN'],
    [404, 'DOWNLOAD_NOT_FOUND'],
    [410, 'DOWNLOAD_NOT_FOUND'],
    [400, 'DOWNLOAD_FAILED'],
  ] as const)('classifies an immediate HTTP %s download response as %s', async (status, code) => {
    const dir = await tempDir();
    const dest = path.join(dir, 'model.gguf');
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
      await expect(
        downloadLlamaCppAsset(asset, dest, 'hf', new AbortController().signal, () => {}),
      ).rejects.toThrow(code);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('classifies an unreachable download host as a network failure', async () => {
    const dir = await tempDir();
    const dest = path.join(dir, 'model.gguf');
    try {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
      await expect(
        downloadLlamaCppAsset(asset, dest, 'hf', new AbortController().signal, () => {}, false, noRetry),
      ).rejects.toThrow('DOWNLOAD_NETWORK');
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('only promotes verified bytes and keeps redirects on the allowed hosts', async () => {
    const dir = await tempDir();
    const fetchMock = vi.fn().mockImplementation(async () => new Response(bytes));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const dest = path.join(dir, 'model.gguf');
      await downloadLlamaCppAsset(asset, dest, 'hf', new AbortController().signal, () => {});
      expect(await readFile(dest)).toEqual(bytes);
      await expect(
        downloadLlamaCppAsset(
          { ...asset, sha256: 'a'.repeat(64) },
          path.join(dir, 'bad.gguf'),
          'hf',
          new AbortController().signal,
          () => {},
        ),
      ).rejects.toThrow('DOWNLOAD_CHECKSUM');
      expect(await readdir(dir)).toEqual(['model.gguf']);
      fetchMock.mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }),
      );
      await expect(
        downloadLlamaCppAsset(
          asset,
          path.join(dir, 'redirect.gguf'),
          'hf',
          new AbortController().signal,
          () => {},
        ),
      ).rejects.toThrow('DOWNLOAD_BLOCKED');
      expect(fetchMock).toHaveBeenLastCalledWith(asset.url, expect.anything());
      expect(await readdir(dir)).toEqual(['model.gguf']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
