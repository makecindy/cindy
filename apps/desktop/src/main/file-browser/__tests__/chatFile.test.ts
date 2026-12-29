import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronPaths = vi.hoisted(() => ({ userDataDir: '' }));

vi.mock('electron', () => ({
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  app: { getPath: () => electronPaths.userDataDir || os.tmpdir(), getAppPath: () => os.tmpdir() },
}));
vi.mock('../remote-deps.js', () => ({ getRemoteFileBrowser: vi.fn() }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { isWorkdirRoot } from '../../../shared/workdirPath';
import { configureUserDataDir } from '../../userDataPath';
import { downloadChatEntry, type ChatDownloadDeps } from '../chat-download';
import {
  buildDevicePathUrl,
  chatFileProgressRequestId,
  fetchChatFile,
  resolveChatHomePath,
  statChatFile,
  toWorkdirRel,
  type ChatFileDeps,
} from '../chat-file';
import { fetchRemoteFileToCache, findStaleCached } from '../remote-file-cache';

function makeDeps(overrides: Partial<ChatFileDeps> = {}): ChatFileDeps {
  return {
    sshStat: vi.fn().mockResolvedValue({ type: 'file', size: 10, mtimeMs: 1000 }),
    sshStatAbs: vi.fn().mockImplementation(async (_host: string, absPath: string) => ({
      absPath,
      type: 'file' as const,
      size: 12,
      mtimeMs: 2000,
    })),
    deviceStat: vi.fn().mockResolvedValue({ type: 'file', size: 10, mtimeMs: 1000 }),
    fetchBigFile: vi.fn().mockResolvedValue('/cache/copy.bin'),
    fetchSshAbsFile: vi.fn().mockResolvedValue('/cache/abs-copy.bin'),
    deviceMediaFetch: vi.fn().mockResolvedValue({ ossKey: 'k1', size: 20 }),
    downloadToFile: vi.fn().mockResolvedValue(undefined),
    removeRemote: vi.fn(),
    fetchToCache: vi.fn(async (_id, executor) => {
      await executor('/cache/tmp.part', () => undefined);
      return '/cache/out.bin';
    }) as unknown as ChatFileDeps['fetchToCache'],
    findStale: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
}

const noop = () => undefined;

describe('chatFileProgressRequestId', () => {
  it('accepts bounded IDs for fetch and download progress', () => {
    expect(chatFileProgressRequestId('request-1')).toBe('request-1');
    expect(chatFileProgressRequestId('a'.repeat(64))).toBe('a'.repeat(64));
  });

  it.each([undefined, null, 42, {}, '', 'a'.repeat(65)])('ignores invalid ID %j', (value) => {
    expect(chatFileProgressRequestId(value)).toBeUndefined();
  });
});

describe('toWorkdirRel', () => {
  it('POSIX:workdir 内出相对路径,外/逃逸/自身 → null', () => {
    expect(toWorkdirRel('/w/proj', '/w/proj/a/b.txt')).toBe('a/b.txt');
    expect(toWorkdirRel('/w/proj/', '/w/proj/a.txt')).toBe('a.txt');
    expect(toWorkdirRel('/w/proj', '/w/other/a.txt')).toBeNull();
    expect(toWorkdirRel('/w/proj', '/w/proj/../up.txt')).toBeNull();
    expect(toWorkdirRel('/w/proj', '/w/proj')).toBeNull();
    expect(toWorkdirRel('/w/proj', '/w/proj2/a.txt')).toBeNull();
  });

  it('`.` 段归一:`/w/./a` 与 `/w/a` 同形(chip join 会保留 ./ 前缀)', () => {
    expect(toWorkdirRel('/w/proj', '/w/proj/./Skills/a.md')).toBe('Skills/a.md');
    expect(toWorkdirRel('C:\\w', 'C:\\w\\.\\a.txt')).toBe('a.txt');
  });

  it('UNC 共享:`\\\\server` 与入库形态 `//server` 同一判据,长路径前缀也归一', () => {
    expect(toWorkdirRel('//server/share/repo', '\\\\server\\share\\repo\\folder')).toBe('folder');
    expect(toWorkdirRel('//Server/Share/repo', '//server/share/repo/a/b.txt')).toBe('a/b.txt');
    expect(toWorkdirRel('//server/share/repo', '\\\\?\\UNC\\server\\share\\repo\\a')).toBe('a');
    expect(toWorkdirRel('//server/share/repo', '//server/share/other/a')).toBeNull();
    expect(toWorkdirRel('//server/share/repo', '/server/share/repo/a')).toBeNull();
    expect(isWorkdirRoot('//server/share/repo', '\\\\SERVER\\share\\repo\\')).toBe(true);
    expect(isWorkdirRoot('//server/share/repo', '\\\\server\\share\\repo\\a')).toBe(false);
  });

  it('Windows:大小写不敏感前缀 + 反斜杠归一,输出 POSIX 相对路径', () => {
    expect(toWorkdirRel('C:\\Users\\me\\proj', 'C:\\Users\\me\\proj\\out\\a.png')).toBe('out/a.png');
    expect(toWorkdirRel('c:/users/me/proj', 'C:\\USERS\\ME\\PROJ\\a.txt')).toBe('a.txt');
    expect(toWorkdirRel('C:\\w', 'D:\\w\\a.txt')).toBeNull();
    expect(toWorkdirRel('C:\\w', 'C:\\w\\..\\a.txt')).toBeNull();
    expect(toWorkdirRel('/w', 'C:\\w\\a.txt')).toBeNull();
  });
});

describe('fetchChatFile — ssh 来源', () => {
  const origin = { kind: 'ssh', remoteHostId: 'h1' } as const;

  it('workdir 内:stat + fetchBigFile(remoteHostId 分支)', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/copy.bin', stale: false, size: 10 });
    expect(deps.sshStat).toHaveBeenCalledWith('h1', '/w', 'a.txt');
    expect(deps.fetchBigFile).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: 'a.txt', remoteHostId: 'h1' }),
      noop,
      undefined,
    );
  });

  it('workdir 外:走 statAbs + fetchSshAbsFile 只读拉取;命中黑名单 → FORBIDDEN', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/tmp/report.md' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/abs-copy.bin', stale: false, size: 12 });
    expect(deps.sshStat).not.toHaveBeenCalled();
    expect(deps.sshStatAbs).toHaveBeenCalledWith('h1', '/tmp/report.md');
    expect(deps.fetchSshAbsFile).toHaveBeenCalledWith(
      { remoteHostId: 'h1', absPath: '/tmp/report.md', size: 12, mtimeMs: 2000 },
      noop,
      undefined,
    );

    const blockedDeps = makeDeps({
      sshStatAbs: vi.fn().mockRejectedValue(Object.assign(new Error('FORBIDDEN: blocked'), { code: 'FORBIDDEN' })),
    });
    const denied = await fetchChatFile({ origin, workdir: '/w', absPath: '/etc/shadow' }, noop, blockedDeps);
    expect(denied).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(blockedDeps.fetchSshAbsFile).not.toHaveBeenCalled();
  });

  it('workdir 内 symlink 指向 workdir 外合法目标 → 回落 statAbs + fetchSshAbsFile', async () => {
    const deps = makeDeps({
      sshStat: vi.fn().mockRejectedValue(new Error('PATH_OUTSIDE_WORKDIR: symlink escapes workdir')),
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/ext-link.md' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/abs-copy.bin', stale: false, size: 12 });
    expect(deps.sshStatAbs).toHaveBeenCalledWith('h1', '/w/ext-link.md');
  });

  it('resolveChatHomePath 经 statAbs 展开 ~/,黑名单/不存在返回 none,传输失败抛出', async () => {
    const deps = makeDeps({
      sshStatAbs: vi.fn().mockResolvedValue({ absPath: '/home/ubuntu/note.md', type: 'file', size: 5, mtimeMs: 1 }),
    });
    expect(await resolveChatHomePath({ origin, href: '~/note.md' }, deps)).toEqual({
      status: 'unique',
      candidates: ['/home/ubuntu/note.md'],
      kind: 'file',
    });

    const denied = makeDeps({
      sshStatAbs: vi.fn().mockRejectedValue(Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' })),
    });
    expect(await resolveChatHomePath({ origin, href: '~/.ssh/id_rsa' }, denied)).toEqual({
      status: 'none',
      candidates: [],
    });

    const offline = makeDeps({
      sshStatAbs: vi.fn().mockRejectedValue(new Error('CHANNEL_CLOSED')),
    });
    await expect(resolveChatHomePath({ origin, href: '~/note.md' }, offline)).rejects.toThrow('CHANNEL_CLOSED');
  });

  it('stat 真 ENOENT / 目录 → NOT_FOUND(不走 stale)', async () => {
    const deps = makeDeps({
      sshStat: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
      findStale: vi.fn().mockResolvedValue('/cache/old.bin'),
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, deps);
    expect(res).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const dirDeps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
    });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/dir' }, noop, dirDeps);
    expect(res2).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it('stat 传输类失败(非 ENOENT):stale 命中回历史副本,miss 回 FETCH_FAILED', async () => {
    const linkDown = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('channel closed'), { code: 'CHANNEL_CLOSED' }));
    const hit = makeDeps({ sshStat: linkDown, findStale: vi.fn().mockResolvedValue('/cache/old.bin') });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.bin', stale: true, size: -1 });

    const miss = makeDeps({ sshStat: linkDown });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, miss);
    expect(res2).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });

  it('取回失败:stale 命中回历史副本,miss 回 FETCH_FAILED', async () => {
    const failFetch = vi.fn().mockRejectedValue(new Error('link down'));
    const hit = makeDeps({
      fetchBigFile: failFetch,
      findStale: vi.fn().mockResolvedValue('/cache/old.bin'),
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.bin', stale: true, size: -1 });

    const miss = makeDeps({ fetchBigFile: failFetch });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, miss);
    expect(res2).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });
});

describe('fetchChatFile — device 来源', () => {
  const origin = { kind: 'device', deviceId: 'd1' } as const;

  it('reports media transfer bytes while the outside-workdir read is still pending', async () => {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    const progress = vi.fn();
    const deps = makeDeps({
      deviceMediaFetch: vi.fn(async (_device, _url, _signal, onProgress) => {
        onProgress?.(0, 20);
        onProgress?.(8, 20);
        await waiting;
        onProgress?.(20, 20);
        return { ossKey: 'k1', size: 20 };
      }),
    });
    const pending = fetchChatFile({ origin, workdir: '/w', absPath: '/other/video.mp4' }, progress, deps);
    expect(progress.mock.calls).toEqual([[0, 20], [8, 20]]);
    expect(deps.fetchToCache).not.toHaveBeenCalled();
    finish();
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(progress).toHaveBeenLastCalledWith(20, 20);
  });

  it('workdir 内:deviceStat + fetchBigFile(deviceId 分支)', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/x/b.png' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/copy.bin', stale: false, size: 10 });
    expect(deps.deviceStat).toHaveBeenCalledWith('d1', '/w', 'x/b.png');
    expect(deps.fetchBigFile).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: 'x/b.png', deviceId: 'd1' }),
      noop,
      undefined,
    );
    expect(deps.deviceMediaFetch).not.toHaveBeenCalled();
  });

  it('Windows 被控端 workdir 内路径正确换算', async () => {
    const deps = makeDeps();
    await fetchChatFile(
      { origin, workdir: 'C:\\Users\\me\\proj', absPath: 'C:\\Users\\me\\proj\\out\\a.png' },
      noop,
      deps,
    );
    expect(deps.deviceStat).toHaveBeenCalledWith('d1', 'C:\\Users\\me\\proj', 'out/a.png');
  });

  it('workdir 外:media:fetch 任意绝对路径通道 → OSS 直下落缓存', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/out.bin', stale: false, size: 20 });
    expect(deps.deviceMediaFetch).toHaveBeenCalledWith(
      'd1',
      buildDevicePathUrl('/other/c.pdf'),
      undefined,
      noop,
    );
    expect(deps.downloadToFile).toHaveBeenCalledWith(
      'k1',
      '/cache/tmp.part',
      undefined,
      expect.any(Function),
      undefined,
    );
    expect(deps.removeRemote).toHaveBeenCalledWith('k1');
    expect(deps.deviceStat).not.toHaveBeenCalled();
  });

  it('workdir 内 stat 传输类失败:走 stale 兜底(deviceStat 同 ssh 语义)', async () => {
    const linkDown = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('device offline'), { code: 'DEVICE_OFFLINE' }));
    const hit = makeDeps({ deviceStat: linkDown, findStale: vi.fn().mockResolvedValue('/cache/old.png') });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/x/b.png' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.png', stale: true, size: -1 });
    const enoent = makeDeps({
      deviceStat: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
      findStale: vi.fn().mockResolvedValue('/cache/old.png'),
    });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/x/b.png' }, noop, enoent);
    expect(res2).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('workdir 外缓存命中(executor 被跳过):仍必须删掉本次上传的 OSS 对象', async () => {
    const deps = makeDeps({
      fetchToCache: vi.fn(async () => '/cache/hit.pdf') as unknown as ChatFileDeps['fetchToCache'],
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/hit.pdf', stale: false, size: 20 });
    expect(deps.downloadToFile).not.toHaveBeenCalled();
    expect(deps.removeRemote).toHaveBeenCalledWith('k1');
  });

  it('workdir 外:fetchToCache 在 executor 执行前抛错 → 补删已上传的 OSS 对象(泄漏回归)', async () => {
    const deps = makeDeps({
      fetchToCache: vi.fn().mockRejectedValue(new Error('disk full')) as unknown as ChatFileDeps['fetchToCache'],
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, deps);
    expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(deps.removeRemote).toHaveBeenCalledWith('k1');
  });

  it('workdir 外:调用方的中止信号贯穿 media:fetch 与 OSS 直下', async () => {
    const abort = new AbortController();
    const transfer = new AbortController();
    const deps = makeDeps({
      fetchToCache: vi.fn(async (_id, executor) => {
        await executor('/cache/tmp.part', () => undefined, transfer.signal);
        return '/cache/out.bin';
      }) as unknown as ChatFileDeps['fetchToCache'],
    });
    await fetchChatFile(
      { origin, workdir: '/w', absPath: '/other/c.pdf' },
      noop,
      deps,
      abort.signal,
    );
    expect(deps.deviceMediaFetch).toHaveBeenCalledWith(
      'd1',
      buildDevicePathUrl('/other/c.pdf'),
      abort.signal,
      noop,
    );
    expect(deps.downloadToFile).toHaveBeenCalledWith(
      'k1',
      '/cache/tmp.part',
      undefined,
      expect.any(Function),
      transfer.signal,
    );
    expect(deps.fetchToCache).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      noop,
      abort.signal,
      { revalidate: true },
    );
  });

  it('workdir 外 media:fetch 失败:stale 兜底 / FETCH_FAILED', async () => {
    const fail = vi.fn().mockRejectedValue(new Error('offline'));
    const hit = makeDeps({
      deviceMediaFetch: fail,
      findStale: vi.fn().mockResolvedValue('/cache/old.pdf'),
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.pdf', stale: true, size: -1 });

    const miss = makeDeps({ deviceMediaFetch: fail });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, miss);
    expect(res2).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });

  it('device + ssh 二跳 workdir 外:URL 附带 ssh 上下文,[PERMISSION_DENIED]→FORBIDDEN,[MEDIA_SOURCE_MISSING]→NOT_FOUND', async () => {
    const twoHopOrigin = {
      kind: 'device' as const,
      deviceId: 'd1',
      ssh: { sessionId: 's1', remoteHostId: 'h1' },
    };
    const deps = makeDeps();
    await fetchChatFile({ origin: twoHopOrigin, workdir: '/w', absPath: '/tmp/out.md' }, noop, deps);
    expect(deps.deviceMediaFetch).toHaveBeenCalledWith(
      'd1',
      buildDevicePathUrl('/tmp/out.md', { sessionId: 's1', remoteHostId: 'h1', workdir: '/w' }),
      undefined,
      noop,
    );
    const otherOrigin = { ...twoHopOrigin, ssh: { ...twoHopOrigin.ssh, remoteHostId: 'h2' } };
    await fetchChatFile({ origin: otherOrigin, workdir: '/w', absPath: '/tmp/out.md' }, noop, deps);
    const [first, second] = vi.mocked(deps.fetchToCache).mock.calls;
    expect(first[0].endpointId).not.toBe(second[0].endpointId);
    expect(first[0].transport).toBe('device-ssh');
    expect(first[4]).toEqual({ revalidate: true });
    const offline = makeDeps({ deviceMediaFetch: vi.fn().mockRejectedValue(new Error('offline')) });
    await fetchChatFile({ origin: otherOrigin, workdir: '/w', absPath: '/tmp/out.md' }, noop, offline);
    expect(offline.findStale).toHaveBeenCalledWith(expect.objectContaining({
      transport: second[0].transport, endpointId: second[0].endpointId, relPath: '/tmp/out.md',
    }));

    const forbidden = makeDeps({
      deviceMediaFetch: vi.fn().mockRejectedValue(new Error('[PERMISSION_DENIED] blocked')),
    });
    expect(
      await fetchChatFile({ origin: twoHopOrigin, workdir: '/w', absPath: '/etc/passwd' }, noop, forbidden),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const missing = makeDeps({
      deviceMediaFetch: vi.fn().mockRejectedValue(new Error('[MEDIA_SOURCE_MISSING] not found')),
    });
    expect(
      await fetchChatFile({ origin: twoHopOrigin, workdir: '/w', absPath: '/tmp/missing.md' }, noop, missing),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });
});

describe('statChatFile — chip 点亮预检', () => {
  const ssh = { kind: 'ssh', remoteHostId: 'h1' } as const;
  const dev = { kind: 'device', deviceId: 'd1' } as const;

  it.each([ssh, dev])('checks command outputs against timestamps from the file-owning host (%j)', async (origin) => {
    const deps = makeDeps();
    const args = { origin, workdir: '/w', absPath: '/w/report.pdf' };
    expect(await statChatFile({ ...args, modifiedWindow: { startMs: 900, endMs: 1100 } }, deps)).toBe('file');
    expect(await statChatFile({ ...args, modifiedWindow: { startMs: 1001, endMs: null } }, deps)).toBe('nonfile');
    expect(await statChatFile({ ...args, modifiedWindow: { startMs: 900, endMs: 1000 } }, deps)).toBe('nonfile');
    const noTimestamp = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'file', size: 10 }),
      sshStat: vi.fn().mockResolvedValue({ type: 'file', size: 10 }),
    });
    expect(await statChatFile({ ...args, modifiedWindow: { startMs: 900, endMs: null } }, noTimestamp)).toBe('nonfile');
  });

  it('文件 → file;目录 → directory(chip 点亮,点击定位侧边栏文件浏览器)', async () => {
    const deps = makeDeps();
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/a.txt' }, deps)).toBe('file');
    const dirDeps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/Skills' }, dirDeps)).toBe('directory');
    expect(await statChatFile({ origin: dev, workdir: '/w', absPath: '/w/Skills' }, dirDeps)).toBe('directory');
  });

  it('`./目录` 形态(截图案例):join 后带 . 段归一,判 directory', async () => {
    const dirDeps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
    });
    const verdict = await statChatFile({ origin: dev, workdir: '/w', absPath: '/w/./Skills' }, dirDeps);
    expect(verdict).toBe('directory');
    expect(dirDeps.deviceStat).toHaveBeenCalledWith('d1', '/w', 'Skills');
  });

  it('不存在(ENOENT/NOT_FOUND)→ nonfile;传输类错误 → unknown(乐观点亮)', async () => {
    const enoent = makeDeps({
      sshStat: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/x.txt' }, enoent)).toBe('nonfile');

    const linkDown = makeDeps({
      sshStat: vi.fn().mockRejectedValue(Object.assign(new Error('channel closed'), { code: 'CHANNEL_CLOSED' })),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/x.txt' }, linkDown)).toBe('unknown');
  });

  it('ssh workdir 外走 statAbs(合法→file/directory,黑名单→forbidden);device workdir 外 → unknown', async () => {
    const deps = makeDeps();
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/tmp/report.md' }, deps)).toBe('file');
    expect(deps.sshStatAbs).toHaveBeenCalledWith('h1', '/tmp/report.md');
    expect(deps.sshStat).not.toHaveBeenCalled();

    const blocked = makeDeps({
      sshStatAbs: vi.fn().mockRejectedValue(Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' })),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/etc/hosts' }, blocked)).toBe('forbidden');

    expect(await statChatFile({ origin: dev, workdir: '/w', absPath: '/etc/hosts' }, deps)).toBe('unknown');
    expect(deps.deviceStat).not.toHaveBeenCalled();
  });
});

describe('fetchChatFile — 参数校验', () => {
  it('缺 workdir / absPath / origin 形态非法 → BAD_ARGS', async () => {
    const deps = makeDeps();
    const ssh = { kind: 'ssh', remoteHostId: 'h1' } as const;
    expect(await fetchChatFile({ origin: ssh, workdir: '', absPath: '/a' }, noop, deps)).toEqual({
      ok: false,
      code: 'BAD_ARGS',
    });
    expect(await fetchChatFile({ origin: ssh, workdir: '/w', absPath: '' }, noop, deps)).toEqual({
      ok: false,
      code: 'BAD_ARGS',
    });
    expect(
      await fetchChatFile(
        { origin: { kind: 'ssh', remoteHostId: '' }, workdir: '/w', absPath: '/a' },
        noop,
        deps,
      ),
    ).toEqual({ ok: false, code: 'BAD_ARGS' });
    expect(
      await fetchChatFile(
        // @ts-expect-error 非法 origin 形态(线上来自 renderer,防御校验)
        { origin: { kind: 'local' }, workdir: '/w', absPath: '/a' },
        noop,
        deps,
      ),
    ).toEqual({ ok: false, code: 'BAD_ARGS' });
  });
});

describe('fetchChatFile — device file outside the workdir, real disk cache', () => {
  const args = { origin: { kind: 'device' as const, deviceId: 'd1' }, workdir: '/w', absPath: '/other/status.txt' };
  const before = 'build: FAILED';
  const sameSize = 'build: PASSED';
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'chat-file-cache-'));
    electronPaths.userDataDir = root;
    configureUserDataDir(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    electronPaths.userDataDir = '';
  });

  function device(wire: 'inline' | 'oss') {
    const remote = { content: before, offline: false };
    const downloadToFile = vi.fn(async (_key: string, dest: string) => writeFile(dest, remote.content));
    const deps = makeDeps({
      deviceMediaFetch: vi.fn(async () => {
        if (remote.offline) throw new Error('offline');
        const size = Buffer.byteLength(remote.content);
        return wire === 'inline'
          ? { ossKey: '', size, inlineBase64: Buffer.from(remote.content).toString('base64') }
          : { ossKey: 'k1', size };
      }),
      downloadToFile,
      fetchToCache: fetchRemoteFileToCache,
      findStale: findStaleCached,
    });
    const open = async () => {
      const result = await fetchChatFile(args, noop, deps);
      if (!result.ok) throw new Error(result.message);
      return { content: await readFile(result.cachePath, 'utf8'), stale: result.stale };
    };
    return { remote, deps, downloadToFile, open };
  }

  it('stores the disk cache under the per-test temporary directory', async () => {
    const { deps } = device('inline');
    const result = await fetchChatFile(args, noop, deps);
    if (!result.ok) throw new Error(result.message);
    expect(result.cachePath.startsWith(root + path.sep)).toBe(true);
    expect(await readFile(result.cachePath, 'utf8')).toBe(before);
  });

  it.each(['inline', 'oss'] as const)('reopen shows a rewrite with the same byte count (%s)', async (wire) => {
    const { remote, open } = device(wire);
    expect(await open()).toEqual({ content: before, stale: false });
    remote.content = sameSize;
    expect(await open()).toEqual({ content: sameSize, stale: false });
  });

  it('does not return the first copy when the size changes and then changes back', async () => {
    const { remote, open } = device('inline');
    await open();
    remote.content = 'build: RUNNING...';
    await open();
    remote.content = sameSize;
    expect(await open()).toEqual({ content: sameSize, stale: false });
  });

  it('download saves the current content, not the earlier copy', async () => {
    const { remote, deps, open } = device('inline');
    await open();
    remote.content = sameSize;
    const fetchFile: ChatDownloadDeps['fetchFile'] = (request, onProgress, signal) =>
      fetchChatFile(request, onProgress, deps, signal);
    const result = await downloadChatEntry(args, noop, {
      ...deps,
      downloadsDir: () => path.join(root, 'downloads'),
      fetchFile,
    } as unknown as ChatDownloadDeps);
    if (!result.ok) throw new Error(result.message);
    expect(await readFile(result.path, 'utf8')).toBe(sameSize);
  });

  it('offline keeps showing the earlier copy and marks it stale', async () => {
    const { remote, open } = device('inline');
    await open();
    remote.content = sameSize;
    remote.offline = true;
    expect(await open()).toEqual({ content: before, stale: true });
  });

  it('a refresh that fails halfway leaves the earlier copy intact', async () => {
    const { remote, downloadToFile, open } = device('oss');
    await open();
    remote.content = sameSize;
    downloadToFile.mockImplementationOnce(async (_key, dest) => {
      await writeFile(dest, 'build');
      throw new Error('connection lost');
    });
    expect(await open()).toEqual({ content: before, stale: true });
  });
});
