/**
 * 端到端 RPC 测试:server(runFileService)与 client(FileServiceClient)
 * 经内存 PassThrough 管道直连,fs 操作落在 mkdtemp fixture 上——不 spawn
 * 进程、不走 SSH,但除传输外整条链路(codec / 分发 / scanner 安全层 /
 * 错误映射)与生产完全一致。
 */

import { promises as fs } from 'node:fs';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile as fsWriteFile, readFile as fsReadFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSensitiveMediaBlocklist } from '@cindy/file-browser-core';

import { runFileService } from '../server.js';
import { FileServiceClient, type FileServiceStream } from '../client.js';
import { FILE_SERVICE_SCHEMA_VERSION } from '../protocol.js';

/** 把两条 PassThrough 包装成 client 侧的 FileServiceStream。 */
function memoryStream(toServer: PassThrough, fromServer: PassThrough): FileServiceStream {
  return {
    write: (data) => void toServer.write(data),
    onStdout: (cb) => {
      const handler = (chunk: Buffer | string): void =>
        cb(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      fromServer.on('data', handler);
      return () => fromServer.off('data', handler);
    },
    onStderr: () => () => {},
    onClose: (cb) => {
      const handler = (): void => cb({ code: 0, signal: null });
      fromServer.on('end', handler);
      return () => fromServer.off('end', handler);
    },
    onError: () => () => {},
    kill: () => {
      toServer.end();
    },
  };
}

describe('remote-file-service RPC end-to-end', () => {
  let workdir: string;
  let toServer: PassThrough;
  let fromServer: PassThrough;
  let serverDone: Promise<void>;
  let client: FileServiceClient;

  beforeEach(async () => {
    workdir = await mkdtemp(path.join(os.tmpdir(), 'rfs-test-'));
    await fsWriteFile(path.join(workdir, '.gitignore'), 'ignored-dir/\n', 'utf8');
    await mkdir(path.join(workdir, 'src'));
    await mkdir(path.join(workdir, 'ignored-dir'));
    await mkdir(path.join(workdir, 'node_modules'));
    await fsWriteFile(path.join(workdir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await fsWriteFile(path.join(workdir, 'README.md'), '# hi\n', 'utf8');
    await fsWriteFile(path.join(workdir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x00, 0x0a]));

    toServer = new PassThrough();
    fromServer = new PassThrough();
    const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    serverDone = runFileService(toServer, fromServer, { logger: silent });
    client = new FileServiceClient({ stream: memoryStream(toServer, fromServer), requestTimeoutMs: 2000 });
  });

  afterEach(async () => {
    client.dispose();
    await serverDone;
    await rm(workdir, { recursive: true, force: true });
  });

  // Unit: the SSH file owner uploads raw bytes. Existing chunk-read cases only
  // cover transfers to a controller; a replaced or out-of-root source must
  // not reach the presigned URL after an authorization delay.
  it('posts a pinned remote file directly to Slack and rejects a changed file or destination', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    try {
      await client.connect();
      const input = { workdir, file: 'blob.bin' };
      const snapshot = await client.request('inspectSlackFile', input);
      const request = { ...input, snapshot, url: 'https://files.slack.com/upload/private-test' };
      expect(await client.request('postSlackFile', request)).toEqual({ uploaded: true });
      expect(fetcher.mock.calls[0][1]).toMatchObject({ body: Buffer.from([0x89, 0x50, 0x00, 0x0a]), redirect: 'error' });
      await expect(client.request('postSlackFile', { ...request, url: 'https://example.org/private-test' })).rejects.toThrow('Slack file upload did not complete');
      await fsWriteFile(path.join(workdir, 'blob.bin'), 'another bill');
      await expect(client.request('postSlackFile', request)).rejects.toThrow('Slack file upload did not complete');
      await expect(client.request('inspectSlackFile', { workdir: path.join(workdir, 'src'), file: '../blob.bin' })).rejects.toThrow('FILE_ACCESS_DENIED');
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { fetcher.mockRestore(); }
  });

  it('handshake reports matching schema version', async () => {
    const info = await client.connect();
    expect(info.schemaVersion).toBe(FILE_SERVICE_SCHEMA_VERSION);
    expect(info.pid).toBeGreaterThan(0);
  });

  it('listDir shows vcs-ignored entries, hides builtin dirs, sorts dirs before files', async () => {
    await client.connect();
    const { entries } = await client.request('listDir', { workdir });
    const names = entries.map((e) => e.name);
    expect(names).toContain('src');
    expect(names).toContain('README.md');
    // 文件树不吃 VCS ignore(honorVcsIgnore: false):真实存在的目录要可见。
    expect(names).toContain('ignored-dir');
    // 内置大目录默认隐藏(hideMetaFiles 与 showIgnoredDirs 是两个独立开关,
    // 后者默认关 = 保持历史行为)。
    expect(names).not.toContain('node_modules');
    expect(entries[0]?.type).toBe('directory');
  });

  it('listDir 带 showIgnoredDirs 时列出内置隐藏目录', async () => {
    await client.connect();
    const { entries } = await client.request('listDir', { workdir, showIgnoredDirs: true });
    expect(entries.map((e) => e.name)).toContain('node_modules');
  });

  it('listDir can return complete entries over the same RPC', async () => {
    await client.connect();
    const { entries } = await client.request('listDir', { workdir, includeIgnored: true, docMode: true });
    expect(entries.map((e) => e.name)).toEqual(expect.arrayContaining(['node_modules', '.gitignore', 'blob.bin']));
    await expect(client.request('listDir', { workdir, includeIgnored: true, maxEntries: 1 })).rejects.toThrow('DIRECTORY_TOO_LARGE');
  });

  // #10863: the RPC must preserve presentation versus transfer enumeration,
  // including alias-relative paths. Unit tier; one real internal junction is
  // the smallest input absent from existing list/read RPC coverage.
  // #10882, unit RPC contract: optional target identity must reach the actual
  // writer; direct scanner coverage alone cannot detect a dropped wire field.
  it('rejects stale link targets through RPC while accepting a fresh read target', async () => {
    await client.connect();
    const data = await client.request('readFile', { workdir, relPath: 'src/a.ts' });
    await expect(client.request('writeFile', { workdir, relPath: 'src/a.ts',
      content: 'lost', expectedResolvedPath: 'other/a.ts' })).rejects.toThrow('FILE_TARGET_CHANGED');
    expect(await fsReadFile(path.join(workdir, 'src/a.ts'), 'utf8')).toBe(data.content);
    await client.request('writeFile', { workdir, relPath: 'src/a.ts',
      content: 'safe', expectedResolvedPath: data.resolvedPath });
    expect(await fsReadFile(path.join(workdir, 'src/a.ts'), 'utf8')).toBe('safe');
  });

  it('browses internal directory links over RPC without following them in complete enumeration', async () => {
    await symlink(path.join(workdir, 'src'), path.join(workdir, 'alias'), 'junction');
    await client.connect();
    const { entries } = await client.request('listDir', { workdir });
    expect(entries).toContainEqual(expect.objectContaining({ relPath: 'alias', type: 'directory', symlinkTarget: 'src' }));
    const children = await client.request('listDir', { workdir, relPath: 'alias' });
    expect(children.entries).toContainEqual(expect.objectContaining({ relPath: 'alias/a.ts' }));
    expect(await client.request('readFile', { workdir, relPath: 'alias/a.ts' }))
      .toMatchObject({ content: 'export const a = 1;\n' });
    const complete = await client.request('listDir', { workdir, includeIgnored: true });
    expect(complete.entries.some(entry => entry.name === 'alias')).toBe(false);
  });

  it('readFile returns content and BINARY_FILE for binaries', async () => {
    await client.connect();
    const file = await client.request('readFile', { workdir, relPath: 'src/a.ts' });
    expect(file.content).toBe('export const a = 1;\n');
    expect(file.truncated).toBe(false);

    await expect(client.request('readFile', { workdir, relPath: 'blob.bin' })).rejects.toMatchObject({
      code: 'BINARY_FILE',
    });
  });

  it('rejects path traversal via OPERATION_FAILED', async () => {
    await client.connect();
    await expect(
      client.request('readFile', { workdir, relPath: '../outside.txt' }),
    ).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
  });

  it('write path: writeFile / createFile / createFolder / renameEntry / deleteEntry', async () => {
    await client.connect();

    await client.request('writeFile', { workdir, relPath: 'README.md', content: '# changed\n' });
    expect(await fsReadFile(path.join(workdir, 'README.md'), 'utf8')).toBe('# changed\n');

    const created = await client.request('createFile', { workdir, relPath: 'src/new.ts' });
    expect(created.type).toBe('file');

    const folder = await client.request('createFolder', { workdir, relPath: 'docs' });
    expect(folder.type).toBe('directory');

    const renamed = await client.request('renameEntry', {
      workdir,
      fromRel: 'src/new.ts',
      toRel: 'src/renamed.ts',
    });
    expect(renamed.relPath).toBe('src/renamed.ts');

    await client.request('deleteEntry', { workdir, relPath: 'src/renamed.ts' });
    const { entries } = await client.request('listDir', { workdir, relPath: 'src' });
    expect(entries.map((e) => e.name)).not.toContain('renamed.ts');
  });

  it('unknown method → UNKNOWN_METHOD; bad params → BAD_REQUEST', async () => {
    await client.connect();
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client.request('nonsense' as any, {}),
    ).rejects.toMatchObject({ code: 'UNKNOWN_METHOD' });
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client.request('readFile', { workdir } as any),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('no rgPath: listAllFiles falls back to JS walk; search fails with RG_UNAVAILABLE', async () => {
    await client.connect();
    // 文件名清单不依赖 rg:纯 JS 遍历 fallback,与文件树同一套 ignore 过滤。
    await fsWriteFile(path.join(workdir, 'ignored-dir', 'hidden.txt'), 'x\n', 'utf8');
    const listed = await client.request('listAllFiles', { workdir });
    expect(listed.truncated).toBe(false);
    expect(listed.files).toContain('README.md');
    expect(listed.files).toContain('src/a.ts');
    expect(listed.files.some((f) => f.startsWith('ignored-dir/'))).toBe(false);
    // 内容搜索仍 rg-only:专属码(不与 BAD_REQUEST 混桶),renderer 映射友好文案。
    await expect(
      client.request('searchStart', { workdir, query: 'x', caseSensitive: false, maxMatches: 10 }),
    ).rejects.toMatchObject({ code: 'RG_UNAVAILABLE' });
  });

  it('readFileChunk round-trips arbitrary (binary) files byte-exactly', async () => {
    await client.connect();
    // 3MB 含 NUL 的模式数据:分片读不做二进制拦截、不做 2MiB 截断。
    const big = Buffer.alloc(3_000_000);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    await fsWriteFile(path.join(workdir, 'big.bin'), big);
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const c = await client.request('readFileChunk', {
        workdir,
        relPath: 'big.bin',
        offset,
        length: 1024 * 1024,
      });
      expect(c.size).toBe(3_000_000);
      const buf = Buffer.from(c.dataBase64, 'base64');
      parts.push(buf);
      offset += buf.length;
      if (c.eof) break;
    }
    expect(Buffer.concat(parts).equals(big)).toBe(true);
  });

  it('watchStart streams fileTree events for real fs changes', async () => {
    await client.connect();
    const events: Array<{ workdir: string; type: string; relPath: string }> = [];
    client.onEvent((evt) => {
      if (evt.event === 'fileTree') {
        events.push(evt.data as { workdir: string; type: string; relPath: string });
      }
    });
    await client.request('watchStart', { workdir });
    // fs.watch 就绪与事件推送都是异步的;写文件后轮询等 coalesce 窗口飞完。
    await new Promise((r) => setTimeout(r, 100));
    await fsWriteFile(path.join(workdir, 'src', 'watched.ts'), 'x\n', 'utf8');
    await vi.waitFor(
      () => {
        if (!events.some((e) => e.relPath === 'src/watched.ts')) throw new Error('no event yet');
      },
      { timeout: 3000, interval: 50 },
    );
    const evt = events.find((e) => e.relPath === 'src/watched.ts');
    expect(evt?.workdir).toBe(workdir);
    expect(['add', 'change']).toContain(evt?.type);
    // 文件树不吃 VCS ignore:往 ignored-dir 写要有事件(目录可见,变化要能刷新)。
    events.length = 0;
    await fsWriteFile(path.join(workdir, 'ignored-dir', 'x.txt'), 'y\n', 'utf8');
    await vi.waitFor(
      () => {
        if (!events.some((e) => e.relPath === 'ignored-dir/x.txt')) throw new Error('no event yet');
      },
      { timeout: 3000, interval: 50 },
    );
    // 内置大目录屏蔽不受开关影响:往 node_modules 写不该有事件。
    events.length = 0;
    await fsWriteFile(path.join(workdir, 'node_modules', 'x.txt'), 'y\n', 'utf8');
    await new Promise((r) => setTimeout(r, 250));
    expect(events.filter((e) => e.relPath.startsWith('node_modules/'))).toEqual([]);
    await client.request('watchStop', { workdir });
  });


  it('channel close rejects pending requests and marks client dead', async () => {
    await client.connect();
    toServer.end();
    fromServer.end();
    await serverDone;
    await new Promise((r) => setTimeout(r, 10));
    expect(client.isDead).toBe(true);
    await expect(client.request('stat', { workdir, relPath: 'README.md' })).rejects.toMatchObject({
      code: 'CHANNEL_CLOSED',
    });
  });
});

// Unit RPC contract for read-only outside-workdir access (statAbs / readFileChunkAbs):
// exercises real PassThrough framing + absFile policy on mkdtemp fixtures, covering
// ~ expansion, sensitive blocklist (literal + symlink escape), baseDir containment,
// maxBytes enforcement, and regular-file-only reads.
describe('remote-file-service statAbs & readFileChunkAbs (outside-workdir read-only)', () => {
  const supportsVerifiedRead = process.platform === 'linux' || process.platform === 'darwin';
  let rootDir: string;
  let fakeHome: string;
  let outsideDir: string;
  let secretDir: string;
  let toServer: PassThrough;
  let fromServer: PassThrough;
  let serverDone: Promise<void>;
  let client: FileServiceClient;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'rfs-abs-test-'));
    fakeHome = path.join(rootDir, 'home');
    outsideDir = path.join(rootDir, 'outside');
    secretDir = path.join(fakeHome, '.ssh');
    await mkdir(path.join(fakeHome, 'docs'), { recursive: true });
    await mkdir(path.join(outsideDir, 'sub'), { recursive: true });
    await mkdir(secretDir, { recursive: true });
    await fsWriteFile(path.join(fakeHome, 'docs', 'note.md'), 'home note\n', 'utf8');
    await fsWriteFile(path.join(outsideDir, 'report.txt'), 'outside content!', 'utf8');
    await fsWriteFile(path.join(outsideDir, 'sub', 'style.css'), 'body{}', 'utf8');
    await fsWriteFile(path.join(secretDir, 'id_ed25519'), 'PRIVATE KEY', 'utf8');
    // Directory junctions work without elevated privileges on Windows as well as POSIX.
    await symlink(secretDir, path.join(outsideDir, 'sneaky-dir'), 'junction');
    await symlink(path.join(fakeHome, 'docs'), path.join(outsideDir, 'escape-dir'), 'junction');

    toServer = new PassThrough();
    fromServer = new PassThrough();
    const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    serverDone = runFileService(toServer, fromServer, {
      logger: silent,
      homeDir: fakeHome,
      sensitiveBlocklist: buildSensitiveMediaBlocklist({ homeDir: fakeHome }),
    });
    client = new FileServiceClient({ stream: memoryStream(toServer, fromServer), requestTimeoutMs: 2000 });
    await client.connect();
  });

  afterEach(async () => {
    client.dispose();
    await serverDone;
    await rm(rootDir, { recursive: true, force: true });
  });

  it('stats and reads an outside-workdir file byte-exactly in chunks', async () => {
    const target = path.join(outsideDir, 'report.txt');
    const st = await client.request('statAbs', { absPath: target });
    expect(st.type).toBe('file');
    expect(st.size).toBe(16);
    expect(st.absPath).toBe(path.resolve(target));

    if (!supportsVerifiedRead) {
      await expect(client.request('readFileChunkAbs', { absPath: target, offset: 0, length: 8 }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
      return;
    }
    const first = await client.request('readFileChunkAbs', { absPath: target, offset: 0, length: 8 });
    expect(first.eof).toBe(false);
    expect(Buffer.from(first.dataBase64, 'base64').toString('utf8')).toBe('outside ');
    const second = await client.request('readFileChunkAbs', { absPath: target, offset: 8, length: 64 });
    expect(second.eof).toBe(true);
    expect(Buffer.from(second.dataBase64, 'base64').toString('utf8')).toBe('content!');
  });

  it('expands ~/ paths against the remote home directory', async () => {
    const st = await client.request('statAbs', { absPath: '~/docs/note.md' });
    expect(st.type).toBe('file');
    expect(st.absPath).toBe(path.join(fakeHome, 'docs', 'note.md'));
    const reading = client.request('readFileChunkAbs', {
      absPath: '~/docs/note.md',
      offset: 0,
      length: 64,
    });
    if (supportsVerifiedRead) {
      expect(Buffer.from((await reading).dataBase64, 'base64').toString('utf8')).toBe('home note\n');
    } else {
      await expect(reading).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it.runIf(process.platform === 'linux').each(['different-path', 'unavailable'])(
    'rejects a Linux read when the opened descriptor path is %s',
    async (status) => {
      const target = path.join(outsideDir, 'report.txt');
      const descriptorPath = vi.spyOn(fs, 'readlink').mockImplementationOnce(async () => {
        if (status === 'unavailable') throw new Error('descriptor path unavailable');
        return path.join(outsideDir, 'another-report.txt');
      });
      try {
        await expect(client.request('readFileChunkAbs', { absPath: target, offset: 0, length: 8 }))
          .rejects.toMatchObject({ code: 'FORBIDDEN' });
      } finally {
        descriptorPath.mockRestore();
      }
    },
  );

  it.runIf(process.platform === 'darwin')('returns FORBIDDEN when Darwin rejects the open path', async () => {
    const open = vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('unsafe path'), { code: 'ELOOP' }));
    try {
      await expect(client.request('readFileChunkAbs', {
        absPath: path.join(outsideDir, 'report.txt'), offset: 0, length: 8,
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(open).toHaveBeenCalledOnce();
      expect(Number(open.mock.calls[0]?.[1]) & 0x20000000).toBe(0x20000000);
    } finally {
      open.mockRestore();
    }
  });

  it('authorizes only directory archives whose entire tree is outside sensitive paths', async () => {
    expect(await client.request('statAbs', { absPath: '~' })).toMatchObject({ type: 'directory' });
    for (const absPath of ['~', path.parse(rootDir).root]) {
      await expect(client.request('statAbs', { absPath, directoryArchive: true }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await client.request('statAbs', { absPath: '~/docs', directoryArchive: true }))
      .toMatchObject({ archiveRoot: await realpath(path.join(fakeHome, 'docs')) });
  });

  it('rejects sensitive blocklist paths directly and through symlinks with FORBIDDEN', async () => {
    await expect(
      client.request('statAbs', { absPath: '~/.ssh/id_ed25519' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      client.request('readFileChunkAbs', {
        absPath: path.join(secretDir, 'id_ed25519'),
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      client.request('statAbs', { absPath: path.join(outsideDir, 'sneaky-dir', 'id_ed25519') }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      client.request('readFileChunkAbs', {
        absPath: path.join(outsideDir, 'sneaky-dir', 'id_ed25519'),
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('enforces baseDir containment lexically and across realpath symlinks', async () => {
    const inside = path.join(outsideDir, 'sub', 'style.css');
    const st = await client.request('statAbs', { absPath: inside, baseDir: outsideDir });
    expect(st.type).toBe('file');
    const reading = client.request('readFileChunkAbs', {
      absPath: inside,
      baseDir: outsideDir,
      offset: 0,
      length: 64,
    });
    if (supportsVerifiedRead) {
      expect(Buffer.from((await reading).dataBase64, 'base64').toString('utf8')).toBe('body{}');
    } else {
      await expect(reading).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // Sibling path outside baseDir
    await expect(
      client.request('statAbs', {
        absPath: path.join(fakeHome, 'docs', 'note.md'),
        baseDir: outsideDir,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Symlink inside baseDir pointing outside baseDir
    await expect(
      client.request('statAbs', {
        absPath: path.join(outsideDir, 'escape-dir', 'note.md'),
        baseDir: outsideDir,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      client.request('readFileChunkAbs', {
        absPath: path.join(outsideDir, 'escape-dir', 'note.md'),
        baseDir: outsideDir,
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects files exceeding maxBytes and rejects reading directories', async () => {
    const reading = client.request('readFileChunkAbs', {
      absPath: path.join(outsideDir, 'report.txt'),
      offset: 0,
      length: 64,
      maxBytes: 4,
    });
    if (supportsVerifiedRead) {
      await expect(reading).rejects.toThrow('FILE_TOO_LARGE');
    } else {
      await expect(reading).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    const dirStat = await client.request('statAbs', { absPath: outsideDir });
    expect(dirStat.type).toBe('directory');
    await expect(
      client.request('readFileChunkAbs', { absPath: outsideDir, offset: 0, length: 64 }),
    ).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
  });
});
