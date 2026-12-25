import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  app: { getPath: () => os.tmpdir(), getAppPath: () => os.tmpdir() },
}));
vi.mock('../remote-deps.js', () => ({ getRemoteFileBrowser: vi.fn() }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  makeSshChunkExecutor,
  materializeSshRemoteMedia,
  serveSshRemoteMedia,
  toWorkdirRelPosix,
  type SshMediaDeps,
} from '../ssh-media';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ssh-media-test-'));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('toWorkdirRelPosix', () => {
  const wd = '/home/u/proj';
  it('workdir 内 → 相对路径', () => {
    expect(toWorkdirRelPosix(wd, '/home/u/proj/out/a.png')).toBe('out/a.png');
    expect(toWorkdirRelPosix(`${wd}/`, '/home/u/proj/a.png')).toBe('a.png');
  });
  it('workdir 外 / 前缀相似 / 自身 / `..` / 非绝对 → null', () => {
    expect(toWorkdirRelPosix(wd, '/tmp/a.png')).toBeNull();
    expect(toWorkdirRelPosix(wd, '/home/u/proj2/a.png')).toBeNull();
    expect(toWorkdirRelPosix(wd, '/home/u/proj')).toBeNull();
    expect(toWorkdirRelPosix(wd, '/home/u/proj/../secret')).toBeNull();
    expect(toWorkdirRelPosix(wd, 'rel/a.png')).toBeNull();
    expect(toWorkdirRelPosix('rel-wd', '/home/u/proj/a.png')).toBeNull();
  });
});

describe('makeSshChunkExecutor', () => {
  it('分片循环写盘(2 片 + eof),进度按累计字节回报', async () => {
    const chunks = [
      { dataBase64: Buffer.from('hello ').toString('base64'), eof: false, size: 11, mtimeMs: 1 },
      { dataBase64: Buffer.from('world').toString('base64'), eof: true, size: 11, mtimeMs: 1 },
    ];
    let call = 0;
    const request = vi.fn(async () => chunks[call++]) as unknown as SshMediaDeps['request'];
    const dest = path.join(tmpDir, 'out.bin');
    const progress = vi.fn();
    await makeSshChunkExecutor(request, 'h1', '/wd', 'out.bin')(dest, progress);
    expect(await readFile(dest, 'utf8')).toBe('hello world');
    expect(progress).toHaveBeenLastCalledWith(11, 11, 'download');
    expect(request).toHaveBeenCalledWith('h1', 'readFileChunk', {
      workdir: '/wd',
      relPath: 'out.bin',
      offset: 0,
      length: 1024 * 1024,
    });
  });

  it('eof 前的空片 → 抛错(防上游异常导致死循环)', async () => {
    const request = vi.fn(async () => ({ dataBase64: '', eof: false, size: 10, mtimeMs: 1 }));
    const dest = path.join(tmpDir, 'bad.bin');
    await expect(
      makeSshChunkExecutor(request as unknown as SshMediaDeps['request'], 'h1', '/wd', 'x')(dest, vi.fn()),
    ).rejects.toThrow('empty chunk before eof');
  });
});

describe('serveSshRemoteMedia', () => {
  const origin = { remoteHostId: 'host-1', workdir: '/home/u/proj' };

  function makeDeps(overrides?: Partial<SshMediaDeps>): SshMediaDeps {
    return {
      request: vi.fn(async () => ({ type: 'file', size: 4, mtimeMs: 1 })) as unknown as SshMediaDeps['request'],
      fetchToCache: vi.fn(async () => {
        const p = path.join(tmpDir, 'cached.png');
        await writeFile(p, Buffer.from([1, 2, 3, 4]));
        return p;
      }),
      ...overrides,
    };
  }

  it('versions remote identity independently of the materialized cache location', async () => {
    let cachePath = '/cache/generation-1/a.png';
    let size = 4;
    let mtimeMs = 1;
    const deps = makeDeps({
      request: vi.fn(async () => ({ type: 'file', size, mtimeMs })) as unknown as SshMediaDeps['request'],
      fetchToCache: vi.fn(async () => cachePath),
    });
    const version = async (host = 'host-1', workdir = '/home/u/proj', rel = 'a.png') => {
      const result = await materializeSshRemoteMedia(
        { remoteHostId: host, workdir },
        `xdt-file://local/?path=${encodeURIComponent(`${workdir}/${rel}`)}`,
        deps,
      );
      if (!result.ok) throw new Error(result.message);
      expect(result.sourceVersion).toMatch(/^[a-f0-9]{64}$/);
      return result.sourceVersion;
    };
    const first = await version();
    cachePath = '/cache/generation-2/a.png';
    expect(await version()).toBe(first);
    expect(await version('host-2')).not.toBe(first);
    expect(await version('host-1', '/other')).not.toBe(first);
    expect(await version('host-1', '/home/u/proj', 'b.png')).not.toBe(first);
    mtimeMs++;
    expect(await version()).not.toBe(first);
    mtimeMs--;
    size++;
    expect(await version()).not.toBe(first);
  });

  it('无路径语义(cache-id / 非 path scheme)→ 400,不触上游', async () => {
    const deps = makeDeps();
    const r = await serveSshRemoteMedia(origin, 'xdt-image://sess/a.png', null, deps);
    expect(r.status).toBe(400);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it('workdir 外合法媒体路径 → 走 statAbs + readFileChunkAbs 返回 200', async () => {
    const request = vi.fn(async (_host: string, method: string, params: Record<string, unknown>) => {
      if (method === 'statAbs') {
        return { absPath: params.absPath as string, type: 'file', size: 4, mtimeMs: 1 };
      }
      throw new Error(`unexpected ${method}`);
    }) as unknown as SshMediaDeps['request'];
    const deps = makeDeps({ request });
    const r = await serveSshRemoteMedia(origin, 'xdt-file://local/?path=%2Ftmp%2Fa.png', null, deps);
    expect(r.status).toBe(200);
    expect(request).toHaveBeenCalledWith('host-1', 'statAbs', { absPath: '/tmp/a.png' });
    expect(deps.fetchToCache).toHaveBeenCalledWith(
      expect.objectContaining({ transport: 'ssh', endpointId: 'host-1', workdir: '', relPath: '/tmp/a.png' }),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('workdir 外命中敏感路径黑名单(FORBIDDEN)→ 403 且不拉字节', async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error('FORBIDDEN: blocked'), { code: 'FORBIDDEN' });
    }) as unknown as SshMediaDeps['request'];
    const deps = makeDeps({ request });
    const r = await serveSshRemoteMedia(origin, 'xdt-file://local/?path=%2Fetc%2Fhosts.png', null, deps);
    expect(r.status).toBe(403);
    expect(deps.fetchToCache).not.toHaveBeenCalled();
  });

  it('allowOutsideWorkdir:false(共享任务访客)→ workdir 外返回 403 且不触 statAbs', async () => {
    const deps = makeDeps();
    const r = await materializeSshRemoteMedia(
      origin,
      'xdt-file://open?path=%2Ftmp%2Fa.png',
      deps,
      { allowOutsideWorkdir: false, allowAnyMime: true },
    );
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(deps.request).not.toHaveBeenCalled();
    expect(deps.fetchToCache).not.toHaveBeenCalled();
  });

  it('allowAnyMime:true(Device-Link media:fetch)放行 .md/.txt,默认 serveSshRemoteMedia 仍 415', async () => {
    const deps = makeDeps({
      request: vi.fn(async () => ({ absPath: '/tmp/note.md', type: 'file', size: 4, mtimeMs: 1 })) as unknown as SshMediaDeps['request'],
    });
    const mediaFetchRes = await materializeSshRemoteMedia(
      origin,
      'xdt-file://open?path=%2Ftmp%2Fnote.md',
      deps,
      { allowAnyMime: true },
    );
    expect(mediaFetchRes).toMatchObject({ ok: true, mime: 'application/octet-stream', relPath: '/tmp/note.md' });

    const protocolRes = await serveSshRemoteMedia(
      origin,
      'xdt-file://local/?path=%2Ftmp%2Fnote.md',
      null,
      deps,
    );
    expect(protocolRes.status).toBe(415);
  });

  it('workdir 内 symlink 指向 workdir 外合法文件 → 同账号回落 statAbs 放行,访客 403', async () => {
    const request = vi.fn(async (_host: string, method: string, params: Record<string, unknown>) => {
      if (method === 'stat') throw new Error('PATH_OUTSIDE_WORKDIR: symlink escapes workdir');
      if (method === 'statAbs') return { absPath: params.absPath as string, type: 'file', size: 4, mtimeMs: 1 };
      throw new Error(`unexpected ${method}`);
    }) as unknown as SshMediaDeps['request'];
    const deps = makeDeps({ request });
    const ownerRes = await materializeSshRemoteMedia(
      origin,
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Flink.png',
      deps,
      { allowOutsideWorkdir: true },
    );
    expect(ownerRes).toMatchObject({ ok: true, relPath: '/home/u/proj/link.png' });

    const guestRes = await materializeSshRemoteMedia(
      origin,
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Flink.png',
      deps,
      { allowOutsideWorkdir: false },
    );
    expect(guestRes).toMatchObject({ ok: false, status: 403 });
  });

  it('非媒体扩展名 → 415(不做任意二进制下载通道)', async () => {
    const r = await serveSshRemoteMedia(
      origin,
      'xdt-file://local/?path=%2Fhome%2Fu%2Fproj%2Fa.exe',
      null,
      makeDeps(),
    );
    expect(r.status).toBe(415);
  });

  it('stat 到目录 → 404', async () => {
    const deps = makeDeps({
      request: vi.fn(async () => ({ type: 'directory', size: 0, mtimeMs: 1 })) as unknown as SshMediaDeps['request'],
    });
    const r = await serveSshRemoteMedia(
      origin,
      'xdt-file://local/?path=%2Fhome%2Fu%2Fproj%2Fdir.png',
      null,
      deps,
    );
    expect(r.status).toBe(404);
  });

  it('happy path:stat → fetchToCache(identity 正确)→ 200 全量', async () => {
    const deps = makeDeps();
    const r = await serveSshRemoteMedia(
      origin,
      'xdt-file://local/?path=%2Fhome%2Fu%2Fproj%2Fout%2Fa.png',
      null,
      deps,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([1, 2, 3, 4]);
    expect(deps.fetchToCache).toHaveBeenCalledWith(
      {
        transport: 'ssh',
        endpointId: 'host-1',
        workdir: '/home/u/proj',
        relPath: 'out/a.png',
        size: 4,
        mtimeMs: 1,
      },
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('materialize 直接返回 device-link 可上传的缓存文件契约', async () => {
    const deps = makeDeps();
    const result = await materializeSshRemoteMedia(
      origin,
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fout%2Fa.png&v=message-1',
      deps,
    );
    expect(result).toEqual({
      ok: true,
      cachePath: path.join(tmpDir, 'cached.png'),
      sourceVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      size: 4,
      mime: 'image/png',
      relPath: 'out/a.png',
    });
  });

  it('range → 206 切片;越界 → 416', async () => {
    const url = 'xdt-file://local/?path=%2Fhome%2Fu%2Fproj%2Fa.png';
    const r206 = await serveSshRemoteMedia(origin, url, 'bytes=1-2', makeDeps());
    expect(r206.status).toBe(206);
    expect(r206.headers.get('content-range')).toBe('bytes 1-2/4');
    expect([...new Uint8Array(await r206.arrayBuffer())]).toEqual([2, 3]);

    const r416 = await serveSshRemoteMedia(origin, url, 'bytes=9-', makeDeps());
    expect(r416.status).toBe(416);
    expect(r416.headers.get('content-range')).toBe('bytes */4');
  });

  it('上游失败(stat / 取回抛错)→ 502', async () => {
    const deps = makeDeps({
      request: vi.fn(async () => {
        throw new Error('ssh channel lost');
      }) as unknown as SshMediaDeps['request'],
    });
    const r = await serveSshRemoteMedia(
      origin,
      'xdt-file://local/?path=%2Fhome%2Fu%2Fproj%2Fa.png',
      null,
      deps,
    );
    expect(r.status).toBe(502);
  });
});

describe('materializeSshRemoteMedia — baseDir / maxBytes 约束', () => {
  const origin = { remoteHostId: 'host-1', workdir: '/home/u/proj' };
  const urlFor = (p: string): string => `xdt-file://open?path=${encodeURIComponent(p)}`;

  function makeDeps(size = 4): { deps: SshMediaDeps; fetchToCache: ReturnType<typeof vi.fn> } {
    const fetchToCache = vi.fn(async () => {
      const p = path.join(tmpDir, 'cached.png');
      await writeFile(p, Buffer.from([1, 2, 3, 4]));
      return p;
    });
    return {
      fetchToCache,
      deps: {
        request: vi.fn(async () => ({ type: 'file', size, mtimeMs: 1 })) as unknown as SshMediaDeps['request'],
        fetchToCache: fetchToCache as unknown as SshMediaDeps['fetchToCache'],
      },
    };
  }

  it('baseDir 内 → 放行', async () => {
    const { deps } = makeDeps();
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/out/a.png'), deps, {
      baseDir: '/home/u/proj/out',
    });
    expect(r.ok).toBe(true);
  });

  it('baseDir 外 → 403,且不拉字节', async () => {
    const { deps, fetchToCache } = makeDeps();
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/other/a.png'), deps, {
      baseDir: '/home/u/proj/out',
    });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.status).toBe(403);
    expect(fetchToCache).not.toHaveBeenCalled();
  });

  it('兄弟目录前缀相似(out2 vs out)不算在内', async () => {
    const { deps } = makeDeps();
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/out2/a.png'), deps, {
      baseDir: '/home/u/proj/out',
    });
    expect(r.ok === false && r.status).toBe(403);
  });

  it('baseDir 就是 workdir 根 → 不额外收窄(workdir 内一律放行)', async () => {
    const { deps } = makeDeps();
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/anywhere/a.png'), deps, {
      baseDir: '/home/u/proj',
    });
    expect(r.ok).toBe(true);
  });

  it('baseDir 落在 workdir 外:目标不在 baseDir 内 → 403;目标在 baseDir 内 → 透传 baseDir 给 statAbs', async () => {
    const { deps, fetchToCache } = makeDeps();
    const denied = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/out/a.png'), deps, {
      baseDir: '/etc',
    });
    expect(denied.ok === false && denied.status).toBe(403);
    expect(fetchToCache).not.toHaveBeenCalled();

    const outsideRequest = vi.fn(async () => ({
      absPath: '/tmp/report/a.png',
      type: 'file',
      size: 4,
      mtimeMs: 1,
    })) as unknown as SshMediaDeps['request'];
    const allowed = await materializeSshRemoteMedia(
      origin,
      urlFor('/tmp/report/a.png'),
      { request: outsideRequest, fetchToCache: fetchToCache as unknown as SshMediaDeps['fetchToCache'] },
      { baseDir: '/tmp/report' },
    );
    expect(allowed.ok).toBe(true);
    expect(outsideRequest).toHaveBeenCalledWith('host-1', 'statAbs', {
      absPath: '/tmp/report/a.png',
      baseDir: '/tmp/report',
    });
  });

  it('maxBytes:远端 stat 超限 → 403,且不把文件拉进 Desktop 缓存', async () => {
    const { deps, fetchToCache } = makeDeps(5_000_000);
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/out/big.css'), deps, {
      maxBytes: 2 * 1024 * 1024,
    });
    expect(r.ok === false && r.status).toBe(403);
    expect(r.ok === false && r.message).toMatch(/超出取件大小上限/);
    expect(fetchToCache).not.toHaveBeenCalled();
  });

  it('on-demand HTML 入口文档允许 .html', async () => {
    const fetchToCache = vi.fn(async () => {
      const p = path.join(tmpDir, 'cached.html');
      await writeFile(p, '<h1>ok</h1>');
      return p;
    });
    const deps: SshMediaDeps = {
      request: vi.fn(async () => ({ type: 'file', size: 9, mtimeMs: 1 })) as unknown as SshMediaDeps['request'],
      fetchToCache: fetchToCache as unknown as SshMediaDeps['fetchToCache'],
    };
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/out/index.html'), deps, {
      baseDir: '/home/u/proj/out',
    });
    expect(r.ok).toBe(true);
    expect(fetchToCache).toHaveBeenCalledTimes(1);
  });

  it('maxBytes 内 → 正常拉取', async () => {
    const { deps, fetchToCache } = makeDeps(1024);
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/out/a.css'), deps, {
      maxBytes: 2 * 1024 * 1024,
    });
    expect(r.ok).toBe(true);
    expect(fetchToCache).toHaveBeenCalledTimes(1);
  });

  it('不传 limits → 行为不变', async () => {
    const { deps } = makeDeps(5_000_000);
    const r = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/out/big.css'), deps);
    expect(r.ok).toBe(true);
  });

  it('percent-encoded bare path falls back on 404 and workdir-with-spaces containment, while rejecting encoded traversal', async () => {
    const fetchToCache = vi.fn(async () => {
      const p = path.join(tmpDir, 'ssh-fallback.png');
      await writeFile(p, 'PNG');
      return p;
    });
    const request = vi.fn(async (_hostId: string, method: string, params: Record<string, unknown>) => {
      if (method === 'stat' && params.relPath === 'My%20Folder/shot.png') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      if (method === 'stat' && params.relPath === 'My Folder/shot.png') {
        return { type: 'file', size: 3, mtimeMs: 1 };
      }
      if (method === 'stat' && params.workdir === '/home/u/My Project' && params.relPath === 'shot.png') {
        return { type: 'file', size: 3, mtimeMs: 1 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }) as unknown as SshMediaDeps['request'];
    const deps: SshMediaDeps = {
      request,
      fetchToCache: fetchToCache as unknown as SshMediaDeps['fetchToCache'],
    };

    const hit = await materializeSshRemoteMedia(origin, urlFor('/home/u/proj/My%20Folder/shot.png'), deps);
    expect(hit.ok).toBe(true);
    expect(hit.ok && hit.relPath).toBe('My Folder/shot.png');

    const spaceWorkdirHit = await materializeSshRemoteMedia(
      { remoteHostId: 'host-1', workdir: '/home/u/My Project' },
      urlFor('/home/u/My%20Project/shot.png'),
      deps,
      { allowOutsideWorkdir: false },
    );
    expect(spaceWorkdirHit.ok).toBe(true);
    expect(spaceWorkdirHit.ok && spaceWorkdirHit.relPath).toBe('shot.png');

    const traversal = await materializeSshRemoteMedia(
      origin,
      urlFor('/home/u/proj/%2e%2e/secret.png'),
      deps,
      { allowOutsideWorkdir: false },
    );
    expect(traversal.ok).toBe(false);
    expect(traversal.ok === false && traversal.status).toBe(404);
  });
});
