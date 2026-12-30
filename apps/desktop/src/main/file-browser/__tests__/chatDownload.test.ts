import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logWarn = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: logWarn, error: vi.fn() }),
}));
vi.mock('../remote-deps.js', () => ({ getRemoteFileBrowser: vi.fn() }));

import { downloadChatEntry, type ChatDownloadDeps } from '../chat-download';
import { downloadSshDirectory, sshTarStream } from '../sshDirectoryDownloadCore';
import { packDirectory } from '../dir-archive';
import { isWorkdirRoot } from '../../../shared/workdirPath';

let tmp: string;
let downloads: string;
let cleanupClock = Date.now() + 1_000_000;
beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-download-test-'));
  downloads = path.join(tmp, 'Downloads');
  logWarn.mockClear();
});
afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

async function buildTar(): Promise<Buffer> {
  const src = path.join(tmp, 'fixture');
  await fsp.mkdir(path.join(src, 'Contents'), { recursive: true });
  await fsp.writeFile(path.join(src, 'Contents', 'a.txt'), 'hello');
  const chunks: Buffer[] = [];
  for await (const c of packDirectory(src, () => undefined)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function buildManyTar(count = 80): Promise<Buffer> {
  const src = await fsp.mkdtemp(path.join(tmp, 'many-'));
  const body = Buffer.alloc(200, 0x61);
  await Promise.all(
    Array.from({ length: count }, (_, i) =>
      fsp.writeFile(path.join(src, `part-${String(i).padStart(4, '0')}.txt`), body),
    ),
  );
  const chunks: Buffer[] = [];
  for await (const c of packDirectory(src, () => undefined)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function holdExclusiveLock(file: string, holdMs: number): Promise<ChildProcess> {
  const quoted = "'" + file.replace(/'/g, "''") + "'";
  const script = `$fs=[IO.File]::Open(${quoted},'Open','Read','None'); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${holdMs}; $fs.Close()`;
  const child = spawn('powershell', ['-NoProfile', '-Command', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    // real-wait: external PowerShell process needs a bounded deadline to report lock readiness.
    const timer = setTimeout(() => reject(new Error('lock timeout ' + out)), 5000);
    child.stdout!.on('data', (data) => {
      out += data.toString();
      if (out.includes('LOCKED')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      if (!out.includes('LOCKED')) {
        clearTimeout(timer);
        reject(new Error('powershell exit ' + code));
      }
    });
    child.stderr!.on('data', () => undefined);
  });
  return child;
}

async function waitChildExit(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  await Promise.race([
    new Promise<void>((resolve) => child.once('exit', () => resolve())),
    // real-wait: wait for the external lock-holder process to exit before removing its lock file.
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
  if (child.exitCode === null) child.kill();
}

function makeDeps(overrides: Partial<ChatDownloadDeps> = {}): ChatDownloadDeps {
  return {
    downloadsDir: () => downloads,
    sshStat: vi.fn().mockResolvedValue({ type: 'file', size: 5, mtimeMs: 1 }),
    deviceStat: vi.fn().mockResolvedValue({ type: 'file', size: 5, mtimeMs: 1 }),
    fetchFile: vi.fn(),
    deviceOp: vi.fn(),
    receivePart: vi.fn(),
    discardPart: vi.fn().mockResolvedValue(undefined),
    sshTar: vi.fn(),
    pollMs: 1,
    ...overrides,
  };
}

const device = { kind: 'device', deviceId: 'dev-1' } as const;
const ssh = { kind: 'ssh', remoteHostId: 'host-1' } as const;

describe('downloadChatEntry', () => {
  it('never probes or exports a same-named device directory for a nested SSH task', async () => {
    const deps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      fetchFile: vi.fn().mockResolvedValue({ ok: false, code: 'FETCH_FAILED', message: '[REMOTE_UNSUPPORTED]' }),
    });
    const origin = { ...device, ssh: { remoteHostId: 'ssh-host', sessionId: 'ssh-session' } };
    for (const absPath of ['/w', '/w/reports', '/tmp/reports']) {
      expect(await downloadChatEntry({ origin, workdir: '/w', absPath }, () => undefined, deps))
        .toEqual({ ok: false, code: 'REMOTE_UNSUPPORTED' });
    }
    expect(deps.fetchFile).toHaveBeenCalledTimes(2);
    expect(deps.deviceStat).not.toHaveBeenCalled();
    expect(deps.deviceOp).not.toHaveBeenCalled();
  });

  it('文件:取回后复制进下载文件夹,重名加编号', async () => {
    const cache = path.join(tmp, 'cache.bin');
    await fsp.writeFile(cache, 'data');
    const deps = makeDeps({
      fetchFile: vi.fn().mockResolvedValue({ ok: true, cachePath: cache, stale: true, size: 4 }),
    });
    const args = { origin: device, workdir: '/w', absPath: '/w/out/report.txt' };

    const first = await downloadChatEntry(args, () => undefined, deps);
    const second = await downloadChatEntry(args, () => undefined, deps);

    expect(first).toEqual({
      ok: true,
      path: path.join(downloads, 'report.txt'),
      stale: true,
      skipped: 0,
    });
    expect(second).toMatchObject({ ok: true, path: path.join(downloads, 'report (1).txt') });
    expect(await fsp.readFile(path.join(downloads, 'report (1).txt'), 'utf8')).toBe('data');
  });

  it.each([
    ['报'.repeat(83) + '.pdf', '报'.repeat(82) + ' (1).pdf'],
    ['文'.repeat(84) + '.md', '文'.repeat(82) + ' (1).md'],
    ['文'.repeat(83) + '📄', '文'.repeat(83) + ' (1)'],
    ['文'.repeat(83) + '.txt', '文'.repeat(82) + ' (1).txt'],
    ['文'.repeat(82) + '📄.txt', '文'.repeat(82) + ' (1).txt'],
    ['文'.repeat(85), '文'.repeat(83) + ' (1)'],
    ['a.' + '文'.repeat(84), 'a.' + '文'.repeat(83) + ' (1)'],
    ['报'.repeat(90) + '.pdf', '报'.repeat(82) + ' (1).pdf', '报'.repeat(83) + '.pdf'],
    ['a.' + '文'.repeat(85), 'download (1)', 'download'],
  ])('文件:首次保存和重名时按完整字符为编号留出空间 (%#)', async (name, numbered, first = name) => {
    const cache = path.join(tmp, 'cache.bin');
    const deps = makeDeps({
      fetchFile: async () => ({ ok: true, cachePath: cache, stale: false, size: 3 }),
    });
    const args = { origin: device, workdir: '/w', absPath: `/w/${name}` };
    await fsp.writeFile(cache, 'old');
    expect(await downloadChatEntry(args, () => undefined, deps)).toMatchObject({
      ok: true, path: path.join(downloads, first),
    });
    await fsp.writeFile(cache, 'new');
    expect(await downloadChatEntry(args, () => undefined, deps)).toMatchObject({
      ok: true, path: path.join(downloads, numbered),
    });
    expect(await fsp.readFile(path.join(downloads, first), 'utf8')).toBe('old');
    expect(await fsp.readFile(path.join(downloads, numbered), 'utf8')).toBe('new');
    expect(await fsp.readdir(downloads)).toHaveLength(2);
  });

  it('文件:同名编号从 9 到 10 时只缩短多出的一个字节', async () => {
    const cache = path.join(tmp, 'cache.bin');
    await fsp.writeFile(cache, 'data');
    const deps = makeDeps({
      fetchFile: async () => ({ ok: true, cachePath: cache, stale: false, size: 4 }),
    });
    const stem = '文'.repeat(82);
    const args = { origin: ssh, workdir: '/w', absPath: `/w/${stem}a.txt` };
    for (let n = 0; n <= 10; n++) {
      const suffix = n === 0 ? '' : ` (${n})`;
      const name = `${stem}${n < 10 ? 'a' : ''}${suffix}.txt`;
      expect(await downloadChatEntry(args, () => undefined, deps)).toMatchObject({
        ok: true, path: path.join(downloads, name),
      });
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    }
    expect(await fsp.readdir(downloads)).toHaveLength(11);
  });

  it('文件:取回链路的失败 code 原样返回', async () => {
    const deps = makeDeps({
      deviceStat: vi.fn().mockRejectedValue(new Error('ENOENT')),
      fetchFile: vi.fn().mockResolvedValue({ ok: false, code: 'NOT_FOUND' }),
    });
    expect(
      await downloadChatEntry(
        { origin: device, workdir: '/w', absPath: '/w/missing.txt' },
        () => undefined,
        deps,
      ),
    ).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it('文件夹(device):旧被控端没有 dirExport 能力 → REMOTE_UNSUPPORTED', async () => {
    const deps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      deviceOp: vi.fn().mockRejectedValue(new Error('unknown op: caps')),
    });
    const res = await downloadChatEntry(
      { origin: device, workdir: '/w', absPath: '/w/Game.app' },
      () => undefined,
      deps,
    );
    expect(res).toMatchObject({ ok: false, code: 'REMOTE_UNSUPPORTED' });
    expect(await fsp.readdir(downloads)).toEqual([]);
  });

  it('文件夹(device):轮询到 done 后取回、解包、改名进下载文件夹', async () => {
    const archive = await buildTar();
    const statuses = [
      { ok: true, state: 'packing', packed: 100, sent: 0, total: 0, skipped: 0 },
      { ok: true, state: 'sending', packed: 0, sent: 10, total: archive.length, skipped: 0 },
      {
        ok: true,
        state: 'done',
        packed: 0,
        sent: archive.length,
        total: archive.length,
        skipped: 1,
        file: { ref: 'peer-ref', size: archive.length, sha256: 'b'.repeat(64) },
      },
    ];
    const deviceOp = vi.fn(async (_id: string, args: Record<string, unknown>) => {
      if (args.op === 'caps') return { ok: true, dirExport: true };
      if (args.op === 'exportDirStart') return { ok: true, transferId: 't1' };
      return statuses.shift();
    });
    const receivePart = vi.fn(async (_id: string, _part: unknown, dest: string) => {
      await fsp.writeFile(dest, archive);
    });
    const phases: string[] = [];
    const deps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      deviceOp: deviceOp as ChatDownloadDeps['deviceOp'],
      receivePart,
    });
    await fsp.mkdir(path.join(downloads, 'Game.app'), { recursive: true });

    const res = await downloadChatEntry(
      { origin: device, workdir: '/w', absPath: '/w/build/Game.app' },
      (_r, _t, phase) => phases.push(phase),
      deps,
    );

    const target = path.join(downloads, 'Game (1).app');
    expect(res).toEqual({ ok: true, path: target, stale: false, skipped: 1 });
    expect(await fsp.readFile(path.join(target, 'Contents', 'a.txt'), 'utf8')).toBe('hello');
    expect(deviceOp).toHaveBeenCalledWith('dev-1', {
      op: 'exportDirStart',
      workdir: '/w',
      relPath: 'build/Game.app',
    });
    expect(receivePart.mock.calls[0][0]).toBe('dev-1');
    expect(phases).toEqual(expect.arrayContaining(['pack', 'upload', 'extract']));
    expect((await fsp.readdir(downloads)).sort()).toEqual(['Game (1).app', 'Game.app']);
  });

  it('文件:复制进下载文件夹失败时不留半截文件', async () => {
    const deps = makeDeps({
      fetchFile: vi.fn().mockResolvedValue({
        ok: true,
        cachePath: path.join(tmp, 'gone.bin'),
        stale: false,
        size: 4,
      }),
    });
    const res = await downloadChatEntry(
      { origin: device, workdir: '/w', absPath: '/w/report.txt' },
      () => undefined,
      deps,
    );
    expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(await fsp.readdir(downloads)).toEqual([]);
  });

  it('工作目录本身按文件夹下载(relPath 为空,不走单文件取回)', async () => {
    const archive = await buildTar();
    const sshTar = vi.fn(async () => {
      const stream = new PassThrough();
      stream.end(archive);
      return { stream, done: Promise.resolve(0), stderr: () => '', kill: vi.fn() };
    });
    const deps = makeDeps({ sshTar });
    const res = await downloadChatEntry(
      { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/' },
      () => undefined,
      deps,
    );
    expect(res).toMatchObject({ ok: true, path: path.join(downloads, 'proj') });
    expect(sshTar).toHaveBeenCalledWith('host-1', '/home/u/proj');
    expect(deps.sshStat).not.toHaveBeenCalled();
    expect(deps.fetchFile).not.toHaveBeenCalled();
  });

  it('Windows 被控端:写法不同的工作目录本身也按目录下载', async () => {
    const deviceOp = vi.fn(async (_id: string, args: Record<string, unknown>) => {
      if (args.op === 'caps') return { ok: true, dirExport: true };
      return { ok: false, message: 'stop here' };
    });
    const deps = makeDeps({ deviceOp: deviceOp as ChatDownloadDeps['deviceOp'] });
    await downloadChatEntry(
      { origin: device, workdir: 'C:/Repo', absPath: 'c:\\repo\\' },
      () => undefined,
      deps,
    );
    expect(deviceOp).toHaveBeenCalledWith('dev-1', {
      op: 'exportDirStart',
      workdir: 'C:/Repo',
      relPath: '',
    });
    expect(deps.fetchFile).not.toHaveBeenCalled();
  });

  it('workdir 外目录下载:SSH 先经 statAbs(命中黑名单返回 FORBIDDEN),合法目录走 sshTar', async () => {
    const archive = await buildTar();
    const sshTar = vi.fn(async () => {
      const stream = new PassThrough();
      stream.end(archive);
      return { stream, done: Promise.resolve(0), stderr: () => '', kill: vi.fn() };
    });
    const deps = makeDeps({
      sshStatAbs: vi.fn().mockResolvedValue({ absPath: '/tmp/deliverables', type: 'directory', size: 0, mtimeMs: 1 }),
      sshTar,
    });
    const ok = await downloadChatEntry(
      { origin: ssh, workdir: '/home/u/proj', absPath: '/tmp/deliverables' },
      () => undefined,
      deps,
    );
    expect(ok).toMatchObject({ ok: true, path: path.join(downloads, 'deliverables') });
    expect(sshTar).toHaveBeenCalledWith('host-1', '/tmp/deliverables');

    const blockedTar = vi.fn();
    const blocked = makeDeps({
      sshStatAbs: vi.fn().mockRejectedValue(Object.assign(new Error('FORBIDDEN: blocked'), { code: 'FORBIDDEN' })),
      sshTar: blockedTar,
    });
    const denied = await downloadChatEntry(
      { origin: ssh, workdir: '/home/u/proj', absPath: '/etc' },
      () => undefined,
      blocked,
    );
    expect(denied).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(blockedTar).not.toHaveBeenCalled();
    expect(blocked.fetchFile).not.toHaveBeenCalled();
  });

  it('workdir 外目录下载(device):经父目录 stat 确认目录后按 absPath + relPath="" 发起 exportDirStart', async () => {
    const deviceOp = vi.fn(async (_id: string, args: Record<string, unknown>) => {
      if (args.op === 'caps') return { ok: true, dirExport: true };
      return { ok: false, message: 'FORBIDDEN: path is not allowed' };
    });
    const deviceStat = vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 });
    const deps = makeDeps({
      deviceStat,
      deviceOp: deviceOp as ChatDownloadDeps['deviceOp'],
    });
    const res = await downloadChatEntry(
      { origin: device, workdir: '/home/u/proj', absPath: '/tmp/output-dir' },
      () => undefined,
      deps,
    );
    expect(deviceStat).toHaveBeenCalledWith('dev-1', '/tmp', 'output-dir');
    expect(deviceOp).toHaveBeenCalledWith('dev-1', {
      op: 'exportDirStart',
      workdir: '/tmp/output-dir',
      relPath: '',
    });
    expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(deps.fetchFile).not.toHaveBeenCalled();
  });

  it('文件夹(device):中途失败时放弃已推来但没取走的分段', async () => {
    const part = (n: number) => ({ ref: `peer-${n}`, size: 10, sha256: String(n).repeat(64) });
    const deviceOp = vi.fn(async (_id: string, args: Record<string, unknown>) => {
      if (args.op === 'caps') return { ok: true, dirExport: true };
      if (args.op === 'exportDirStart') return { ok: true, transferId: 't1' };
      return {
        ok: true,
        state: 'done',
        packed: 0,
        sent: 20,
        total: 20,
        skipped: 0,
        parts: [part(1), part(2)],
        file: { size: 20, parts: [part(1), part(2)] },
      };
    });
    let calls = 0;
    const receivePart = vi.fn(async (_id: string, _part: unknown, dest: string) => {
      if (++calls === 2) throw new Error('FILE_PEER_INTEGRITY');
      await fsp.writeFile(dest, Buffer.alloc(10));
    });
    const deps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      deviceOp: deviceOp as ChatDownloadDeps['deviceOp'],
      receivePart,
    });
    const res = await downloadChatEntry(
      { origin: device, workdir: '/w', absPath: '/w/Game.app' },
      () => undefined,
      deps,
    );
    expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(deps.discardPart).toHaveBeenCalledTimes(1);
    expect(deps.discardPart).toHaveBeenCalledWith('dev-1', part(2));
    expect(await fsp.readdir(downloads)).toEqual([]);
  });

  it('文件夹(device):远端导出失败 → FETCH_FAILED,不留暂存目录', async () => {
    const deps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      deviceOp: vi.fn(async (_id: string, args: Record<string, unknown>) => {
        if (args.op === 'caps') return { ok: true, dirExport: true };
        if (args.op === 'exportDirStart') return { ok: true, transferId: 't1' };
        return {
          ok: true,
          state: 'error',
          message: 'ENOSPC: no space left',
          parts: [{ ref: 'peer-a', size: 5, sha256: 'c'.repeat(64) }],
        };
      }) as ChatDownloadDeps['deviceOp'],
    });
    const res = await downloadChatEntry(
      { origin: device, workdir: '/w', absPath: '/w/Game.app' },
      () => undefined,
      deps,
    );
    expect(res).toMatchObject({ ok: false, code: 'NO_SPACE' });
    expect(deps.discardPart).toHaveBeenCalledWith('dev-1', {
      ref: 'peer-a',
      size: 5,
      sha256: 'c'.repeat(64),
    });
    expect(await fsp.readdir(downloads)).toEqual([]);
  });

  it.each(['directory', 'file'] as const)(
    'keeps a directory name reserved during a concurrent %s download',
    async (kind) => {
      const archive = await buildTar();
      const cache = path.join(tmp, 'cache.bin');
      await fsp.writeFile(cache, 'second');
      const deps = makeDeps({
        sshStat: async () => ({ type: 'directory', size: 0, mtimeMs: 1 }),
        sshTar: async () => {
          const stream = new PassThrough();
          stream.end(archive);
          return { stream, done: Promise.resolve(0), stderr: () => '', kill: vi.fn() };
        },
      });
      const secondName = process.platform === 'win32' ? '数据 a' : '数据 A';
      const secondPath = path.join(downloads, `${secondName} (1)`);
      const rename = fsp.rename;
      let second: Awaited<ReturnType<typeof downloadChatEntry>> | undefined;
      const publish = vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => {
        second = await downloadChatEntry(
          { origin: ssh, workdir: '/work', absPath: `/work/${secondName}` },
          () => undefined,
          {
            ...deps,
            sshStat: async () => ({ type: kind, size: 6, mtimeMs: 1 }),
            fetchFile: async () => ({ ok: true, cachePath: cache, stale: false, size: 6 }),
          },
        );
        await rename(from, to);
      });
      try {
        const first = await downloadChatEntry(
          { origin: ssh, workdir: '/work', absPath: '/work/数据 A' }, () => undefined, deps,
        );
        const firstPath = path.join(downloads, '数据 A');
        expect(first).toMatchObject({ ok: true, path: firstPath });
        expect(second).toMatchObject({ ok: true, path: secondPath });
        expect(await fsp.readFile(path.join(firstPath, 'Contents', 'a.txt'), 'utf8')).toBe('hello');
        if (kind === 'file') expect(await fsp.readFile(secondPath, 'utf8')).toBe('second');
        else expect(await fsp.readFile(path.join(secondPath, 'Contents', 'a.txt'), 'utf8')).toBe('hello');
        expect(await fsp.readdir(downloads)).toHaveLength(2);
      } finally {
        publish.mockRestore();
      }
    },
  );

  describe('SSH directory download lifecycle', () => {
    const request = { origin: ssh, workdir: '/demo', absPath: '/demo' };
    const cancelled = { ok: false, code: 'FETCH_FAILED', message: 'Error: DOWNLOAD_CANCELLED' };

    function openChannel() {
      const channel = new EventEmitter();
      const kill = vi.fn();
      const subscribe = (name: string) => <T>(listener: (value: T) => void) => {
        channel.on(name, listener);
        return () => { channel.off(name, listener); };
      };
      const tar = sshTarStream({
        onStdoutBytes: subscribe('bytes'),
        onStderr: subscribe('stderr'),
        onClose: subscribe('close'),
        onError: subscribe('failure'),
        kill,
      });
      return { channel, kill, tar };
    }

    async function expectCancelled(result: ReturnType<typeof downloadChatEntry>) {
      expect(await result).toMatchObject(cancelled);
    }

    it.each([0, 1])('preserves files, progress and skip counts for remote exit %i', async (code) => {
      const archive = await buildTar();
      const { channel, kill, tar } = openChannel();
      const progress = vi.fn();
      const deps = makeDeps({
        sshTar: async () => {
          channel.emit('bytes', archive);
          channel.emit('close', { code, signal: null });
          return tar;
        },
      });
      const result = await downloadChatEntry(request, progress, deps);
      expect(result).toMatchObject({ ok: true, skipped: code });
      expect(await fsp.readFile(path.join(downloads, 'demo', 'Contents', 'a.txt'), 'utf8')).toBe('hello');
      expect(progress).toHaveBeenCalledWith(archive.length, 0, 'download');
      expect(kill).not.toHaveBeenCalled();
      expect(channel.eventNames()).toEqual([]);
    });

    it('returns before SSH setup finishes and stops a late handle', async () => {
      const controller = new AbortController();
      const stream = new PassThrough();
      const kill = vi.fn();
      const archive = await buildTar();
      const gate = Promise.withResolvers<void>();
      const opening = Promise.withResolvers<void>();
      const sshTar = vi.fn(async () => {
        opening.resolve();
        await gate.promise;
        stream.end(archive);
        return { stream, kill, done: Promise.resolve(0), stderr: () => '' };
      });
      const result = downloadChatEntry(request, vi.fn(), makeDeps({ sshTar }), controller.signal);
      await opening.promise;
      controller.abort();
      try {
        await expectCancelled(result);
        expect(sshTar).toHaveBeenCalledWith('host-1', '/demo', controller.signal);
        expect(await fsp.readdir(downloads)).toEqual([]);
      } finally {
        gate.resolve();
        await result;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(kill).toHaveBeenCalledTimes(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(stream.destroyed).toBe(true);
    });

    it('reports a connection error delivered before the stream reaches the unpacker', async () => {
      const { channel, kill, tar } = openChannel();
      const deps = makeDeps({
        sshTar: async () => {
          channel.emit('failure', new Error('SSH lost during setup'));
          await new Promise<void>((resolve) => setImmediate(resolve));
          return tar;
        },
      });
      const result = await downloadChatEntry(request, vi.fn(), deps);
      expect(result).toMatchObject({ ok: false, code: 'FETCH_FAILED', message: 'Error: SSH lost during setup' });
      expect(kill).toHaveBeenCalledTimes(1);
      expect(channel.eventNames()).toEqual([]);
      expect(await fsp.readdir(downloads)).toEqual([]);
    });

    it.each(['cancel', 'disconnect'])('drains pending file writes on %s and leaves no partial folder', async (reason) => {
      const archive = await buildTar();
      const stream = new PassThrough();
      const kill = vi.fn();
      const controller = new AbortController();
      const deps = makeDeps({
        sshTar: async () => {
          stream.write(archive.subarray(0, archive.length - 1024));
          return { stream, kill, done: Promise.resolve(null), stderr: () => '' };
        },
      });
      const result = await downloadChatEntry(request, () => {
        if (reason === 'cancel') controller.abort();
        else stream.destroy(new Error('SSH disconnected'));
      }, deps, controller.signal);
      expect(result).toMatchObject(reason === 'cancel' ? cancelled : {
        ok: false, code: 'FETCH_FAILED', message: 'Error: SSH disconnected',
      });
      expect(kill).toHaveBeenCalledTimes(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(stream.destroyed).toBe(true);
      expect(await fsp.readdir(downloads)).toEqual([]);
    });

    it('rejects an otherwise readable archive when SSH closes without an exit status', async () => {
      const archive = await buildTar();
      const deps = makeDeps({
        sshTar: async () => ({
          stream: new PassThrough().end(archive.subarray(0, archive.length - 1024)),
          done: Promise.resolve(undefined),
          stderr: () => '',
          kill: vi.fn(),
        }),
      });
      expect(await downloadChatEntry(request, vi.fn(), deps)).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
      expect(await fsp.readdir(downloads)).toEqual([]);
    });

    it('does not wait for a remote exit after cancellation at EOF', async () => {
      const archive = await buildTar();
      const controller = new AbortController();
      const kill = vi.fn();
      const done = Promise.withResolvers<number>();
      const atExit = Promise.withResolvers<void>();
      const deps = makeDeps({
        sshTar: async () => ({
          stream: new PassThrough().end(archive),
          get done() { atExit.resolve(); return done.promise; },
          stderr: () => '',
          kill,
        }),
      });
      const result = downloadChatEntry(request, vi.fn(), deps, controller.signal);
      await atExit.promise;
      controller.abort();
      try {
        await expectCancelled(result);
      } finally {
        done.resolve(0);
        await result;
      }
      expect(kill).toHaveBeenCalledTimes(1);
      expect(await fsp.readdir(downloads)).toEqual([]);
    });

    it('stops an idle SSH source immediately when extraction destroys the input', async () => {
      const { channel, kill, tar } = openChannel();
      await expect(
        downloadSshDirectory(
          async () => tar,
          async (input) => {
            const sink = new Writable({
              write(_chunk, _enc, cb) {
                cb();
              },
            });
            setImmediate(() => sink.destroy(new Error('staging disappeared')));
            await pipeline(input, sink);
            return 0;
          },
          vi.fn(),
        ),
      ).rejects.toThrow('staging disappeared');
      expect(kill).toHaveBeenCalledTimes(1);
      expect(tar.stream.destroyed).toBe(true);
      expect(channel.eventNames()).toEqual([]);
    });
  });

  it('文件夹(ssh):远端 tar 流直接解包', async () => {
    const archive = await buildTar();
    const sshTar = vi.fn(async () => {
      const stream = new PassThrough();
      stream.end(archive);
      return { stream, done: Promise.resolve(0), stderr: () => '', kill: vi.fn() };
    });
    const deps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      sshTar,
    });
    const res = await downloadChatEntry(
      { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' },
      () => undefined,
      deps,
    );
    expect(res).toEqual({ ok: true, path: path.join(downloads, 'dist'), stale: false, skipped: 0 });
    expect(sshTar).toHaveBeenCalledWith('host-1', '/home/u/proj/dist');
    expect(await fsp.readFile(path.join(downloads, 'dist', 'Contents', 'a.txt'), 'utf8')).toBe(
      'hello',
    );
  });

  it('文件夹(ssh):通道异常关闭(无退出码)即使收到过内容也判失败', async () => {
    const archive = await buildTar();
    const deps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      sshTar: vi.fn(async () => {
        const stream = new PassThrough();
        stream.end(archive);
        return { stream, done: Promise.resolve(null), stderr: () => '', kill: vi.fn() };
      }),
    });
    const res = await downloadChatEntry(
      { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' },
      () => undefined,
      deps,
    );
    expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(await fsp.readdir(downloads)).toEqual([]);
  });

  it('文件:中止信号传入取回链路,取回期间中止则不落盘', async () => {
    const cache = path.join(tmp, 'cache.bin');
    await fsp.writeFile(cache, 'data');
    const abort = new AbortController();
    const fetchFile = vi.fn(async (_a: unknown, _p: unknown, signal?: AbortSignal) => {
      expect(signal).toBe(abort.signal);
      abort.abort();
      return { ok: true as const, cachePath: cache, stale: false, size: 4 };
    });
    const deps = makeDeps({ fetchFile: fetchFile as ChatDownloadDeps['fetchFile'] });
    const res = await downloadChatEntry(
      { origin: device, workdir: '/w', absPath: '/w/report.txt' },
      () => undefined,
      deps,
      abort.signal,
    );
    expect(res).toMatchObject({ ok: false });
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(await fsp.readdir(downloads).catch(() => [])).toEqual([]);
  });

  it('发起方消失(abort)后停止轮询,不落盘', async () => {
    const abort = new AbortController();
    let polls = 0;
    const deps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      deviceOp: vi.fn(async (_id: string, args: Record<string, unknown>) => {
        if (args.op === 'caps') return { ok: true, dirExport: true };
        if (args.op === 'exportDirStart') return { ok: true, transferId: 't1' };
        if (++polls === 2) abort.abort();
        return { ok: true, state: 'packing', packed: 1, sent: 0, total: 0, skipped: 0, parts: [] };
      }) as ChatDownloadDeps['deviceOp'],
    });
    const res = await downloadChatEntry(
      { origin: device, workdir: '/w', absPath: '/w/Game.app' },
      () => undefined,
      deps,
      abort.signal,
    );
    expect(res).toMatchObject({ ok: false });
    expect(polls).toBe(2);
    expect(await fsp.readdir(downloads)).toEqual([]);
  });

  it('文件夹(ssh):tar 失败且没有任何输出 → FETCH_FAILED', async () => {
    const deps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
      sshTar: vi.fn(async () => {
        const stream = new PassThrough();
        stream.end();
        return {
          stream,
          done: Promise.resolve(127),
          stderr: () => 'tar: not found',
          kill: vi.fn(),
        };
      }),
    });
    const res = await downloadChatEntry(
      { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' },
      () => undefined,
      deps,
    );
    expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(await fsp.readdir(downloads)).toEqual([]);
  });
  describe('取消与暂存清理', () => {
    it('开始前取消在首个远端调用前返回DOWNLOAD_CANCELLED，保留BAD_ARGS和本地拒绝优先级', async () => {
      const abort = new AbortController();
      abort.abort();
      const sshStatAbs = vi.fn();
      const deps = makeDeps({ sshStatAbs });
      expect(await downloadChatEntry({} as never, () => undefined, deps, abort.signal)).toEqual({
        ok: false,
        code: 'BAD_ARGS',
      });
      const nested = { ...device, ssh: { remoteHostId: 'ssh-host', sessionId: 'ssh-session' } };
      expect(
        await downloadChatEntry(
          { origin: nested, workdir: '/w', absPath: '/w' },
          () => undefined,
          deps,
          abort.signal,
        ),
      ).toEqual({ ok: false, code: 'REMOTE_UNSUPPORTED' });
      for (const origin of [device, ssh]) {
        expect(
          await downloadChatEntry(
            { origin, workdir: '/w', absPath: '/w/Game.app' },
            () => undefined,
            deps,
            abort.signal,
          ),
        ).toEqual({ ok: false, code: 'FETCH_FAILED', message: 'Error: DOWNLOAD_CANCELLED' });
      }
      expect(deps.sshStat).not.toHaveBeenCalled();
      expect(sshStatAbs).not.toHaveBeenCalled();
      expect(deps.deviceStat).not.toHaveBeenCalled();
      expect(deps.fetchFile).not.toHaveBeenCalled();
      expect(deps.deviceOp).not.toHaveBeenCalled();
      expect(deps.receivePart).not.toHaveBeenCalled();
      expect(deps.sshTar).not.toHaveBeenCalled();
      expect(await fsp.readdir(downloads).catch(() => [])).toEqual([]);
    });

    it('设备目录进入前已取消时不发 caps 或 exportDirStart', async () => {
      const abort = new AbortController();
      const statEntered = Promise.withResolvers<void>();
      const statGate = Promise.withResolvers<void>();
      const deviceOp = vi.fn();
      const deps = makeDeps({
        deviceStat: vi.fn(async () => {
          statEntered.resolve();
          await statGate.promise;
          return { type: 'directory' as const, size: 0, mtimeMs: 1 };
        }),
        deviceOp: deviceOp as ChatDownloadDeps['deviceOp'],
      });
      const pending = downloadChatEntry(
        { origin: device, workdir: '/w', absPath: '/w/Game.app' },
        () => undefined,
        deps,
        abort.signal,
      );
      await statEntered.promise;
      abort.abort();
      statGate.resolve();
      expect(await pending).toEqual({
        ok: false,
        code: 'FETCH_FAILED',
        message: 'Error: DOWNLOAD_CANCELLED',
      });
      expect(deviceOp).not.toHaveBeenCalled();
      expect(deps.receivePart).not.toHaveBeenCalled();
      expect(deps.fetchFile).not.toHaveBeenCalled();
      expect(deps.sshTar).not.toHaveBeenCalled();
      expect(await fsp.readdir(downloads).catch(() => [])).toEqual([]);
    });

    it.each(['resolve', 'reject'] as const)(
      '设备目录:caps 等待期间取消(%s)不再启动 export',
      async (outcome) => {
        const abort = new AbortController();
        const capsEntered = Promise.withResolvers<void>();
        const capsGate = Promise.withResolvers<void>();
        const start = vi.fn();
        const deviceOp = vi.fn(async (_id: string, args: Record<string, unknown>) => {
          if (args.op === 'caps') {
            capsEntered.resolve();
            await capsGate.promise;
            if (outcome === 'reject') {
              throw Object.assign(new Error('CAPS_ABORTED'), { name: 'AbortError' });
            }
            return { ok: true, dirExport: true };
          }
          start();
          return { ok: true, transferId: 't1' };
        });
        const deps = makeDeps({
          deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
          deviceOp: deviceOp as ChatDownloadDeps['deviceOp'],
        });
        const result = downloadChatEntry(
          { origin: device, workdir: '/w', absPath: '/w/Game.app' },
          () => undefined,
          deps,
          abort.signal,
        );
        await capsEntered.promise;
        abort.abort();
        capsGate.resolve();
        expect(await result).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: DOWNLOAD_CANCELLED',
        });
        expect(deviceOp.mock.calls.map((call) => call[1]?.op)).toEqual(['caps']);
        expect(start).not.toHaveBeenCalled();
        expect(await fsp.readdir(downloads).catch(() => [])).toEqual([]);
      },
    );

    it.each(['resolve', 'reject'] as const)(
      '设备目录:exportDirStart 等待期间取消(%s)归一为 DOWNLOAD_CANCELLED',
      async (outcome) => {
        const abort = new AbortController();
        const startEntered = Promise.withResolvers<void>();
        const startGate = Promise.withResolvers<void>();
        const deviceOp = vi.fn(async (_id: string, args: Record<string, unknown>) => {
          if (args.op === 'caps') return { ok: true, dirExport: true };
          if (args.op === 'exportDirStart') {
            startEntered.resolve();
            await startGate.promise;
            if (outcome === 'reject') {
              throw new DOMException('The operation was aborted', 'AbortError');
            }
            return { ok: true, transferId: 't1' };
          }
          return { ok: true, state: 'done', file: null };
        });
        const deps = makeDeps({
          deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
          deviceOp: deviceOp as ChatDownloadDeps['deviceOp'],
        });
        const result = downloadChatEntry(
          { origin: device, workdir: '/w', absPath: '/w/Game.app' },
          () => undefined,
          deps,
          abort.signal,
        );
        await startEntered.promise;
        abort.abort();
        startGate.resolve();
        expect(await result).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: DOWNLOAD_CANCELLED',
        });
        expect(deviceOp.mock.calls.map((call) => call[1]?.op)).toEqual(['caps', 'exportDirStart']);
        expect(await fsp.readdir(downloads).catch(() => [])).toEqual([]);
      },
    );

    it('设备目录:exportDirStart 真实异常且未取消时原样返回', async () => {
      const deps = makeDeps({
        deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
        deviceOp: vi.fn(async (_id: string, args: Record<string, unknown>) => {
          if (args.op === 'caps') return { ok: true, dirExport: true };
          throw new Error('START_BOOM');
        }) as ChatDownloadDeps['deviceOp'],
      });
      const res = await downloadChatEntry(
        { origin: device, workdir: '/w', absPath: '/w/Game.app' },
        () => undefined,
        deps,
      );
      expect(res).toEqual({ ok: false, code: 'FETCH_FAILED', message: 'Error: START_BOOM' });
      expect(await fsp.readdir(downloads).catch(() => [])).toEqual([]);
    });

    it('设备目录:传输中取消统一返回 DOWNLOAD_CANCELLED 并清理未取分片', async () => {
      const abort = new AbortController();
      const part = (n: number) => ({ ref: `peer-${n}`, size: 10, sha256: String(n).repeat(64) });
      const deps = makeDeps({
        deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
        deviceOp: vi.fn(async (_id: string, args: Record<string, unknown>) => {
          if (args.op === 'caps') return { ok: true, dirExport: true };
          if (args.op === 'exportDirStart') return { ok: true, transferId: 't1' };
          return {
            ok: true,
            state: 'done',
            packed: 0,
            sent: 20,
            total: 20,
            skipped: 0,
            parts: [part(1), part(2)],
            file: { size: 20, parts: [part(1), part(2)] },
          };
        }) as ChatDownloadDeps['deviceOp'],
        receivePart: vi.fn(async () => {
          abort.abort();
          throw new DOMException('The operation was aborted', 'AbortError');
        }),
      });
      const res = await downloadChatEntry(
        { origin: device, workdir: '/w', absPath: '/w/Game.app' },
        () => undefined,
        deps,
        abort.signal,
      );
      expect(res).toEqual({
        ok: false,
        code: 'FETCH_FAILED',
        message: 'Error: DOWNLOAD_CANCELLED',
      });
      expect(deps.discardPart).toHaveBeenCalledTimes(2);
      expect(deps.discardPart).toHaveBeenCalledWith('dev-1', part(1));
      expect(deps.discardPart).toHaveBeenCalledWith('dev-1', part(2));
      expect(await fsp.readdir(downloads)).toEqual([]);
    });

    it('真实错误进入设备 catch 后才取消不改变原错误', async () => {
      const abort = new AbortController();
      const discardEntered = Promise.withResolvers<void>();
      const discardGate = Promise.withResolvers<void>();
      const part = { ref: 'peer-a', size: 5, sha256: 'e'.repeat(64) };
      const discardPart = vi.fn(async () => {
        discardEntered.resolve();
        await discardGate.promise;
      });
      const deps = makeDeps({
        deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
        deviceOp: vi.fn(async (_id: string, args: Record<string, unknown>) => {
          if (args.op === 'caps') return { ok: true, dirExport: true };
          if (args.op === 'exportDirStart') return { ok: true, transferId: 't1' };
          return {
            ok: true,
            state: 'error',
            message: 'REAL_EXPORT_FAILURE',
            packed: 0,
            sent: 0,
            total: 0,
            skipped: 0,
            parts: [part],
          };
        }) as ChatDownloadDeps['deviceOp'],
        discardPart,
      });
      const pending = downloadChatEntry(
        { origin: device, workdir: '/w', absPath: '/w/Game.app' },
        () => undefined,
        deps,
        abort.signal,
      );
      await discardEntered.promise;
      abort.abort();
      discardGate.resolve();
      expect(await pending).toEqual({
        ok: false,
        code: 'FETCH_FAILED',
        message: 'Error: REAL_EXPORT_FAILURE',
      });
      expect(discardPart).toHaveBeenCalledTimes(1);
      expect(await fsp.readdir(downloads)).toEqual([]);
    });

    it('设备目录:receivePart 失败后清理期间取消仍返回当时的真实错误', async () => {
      const abort = new AbortController();
      const part = (n: number) => ({ ref: `peer-${n}`, size: 10, sha256: String(n).repeat(64) });
      const realRm = fsp.rm.bind(fsp);
      const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(((
        ...args: Parameters<typeof fsp.rm>
      ) => {
        const target = String(args[0]);
        if (target.includes('.cindy-download-') && target.endsWith('.part')) abort.abort();
        return realRm(...args);
      }) as typeof fsp.rm);
      try {
        const res = await downloadChatEntry(
          { origin: device, workdir: '/w', absPath: '/w/Game.app' },
          () => undefined,
          makeDeps({
            deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
            deviceOp: vi.fn(async (_id: string, args: Record<string, unknown>) => {
              if (args.op === 'caps') return { ok: true, dirExport: true };
              if (args.op === 'exportDirStart') return { ok: true, transferId: 't1' };
              return {
                ok: true,
                state: 'done',
                packed: 0,
                sent: 20,
                total: 20,
                skipped: 0,
                parts: [part(1), part(2)],
                file: { size: 20, parts: [part(1), part(2)] },
              };
            }) as ChatDownloadDeps['deviceOp'],
            receivePart: vi.fn(async () => {
              throw new Error('REAL_RECEIVE_FAILURE');
            }),
          }),
          abort.signal,
        );
        expect(res).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: REAL_RECEIVE_FAILURE',
        });
      } finally {
        rmSpy.mockRestore();
      }
    });
    it('SSH 目录:真实错误返回后清理期间取消仍保留原错误', async () => {
      const abort = new AbortController();
      const rmEntered = Promise.withResolvers<void>();
      const rmGate = Promise.withResolvers<void>();
      const realRm = fsp.rm.bind(fsp);
      const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(((
        ...args: Parameters<typeof fsp.rm>
      ) => {
        if (String(args[0]).includes('.cindy-download-')) {
          rmEntered.resolve();
          return rmGate.promise.then(() => realRm(...args));
        }
        return realRm(...args);
      }) as typeof fsp.rm);
      try {
        const pending = downloadChatEntry(
          { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' },
          () => undefined,
          makeDeps({
            sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
            sshTar: vi.fn().mockRejectedValue(new Error('SSH_REAL_BOOM')),
          }),
          abort.signal,
        );
        await rmEntered.promise;
        abort.abort();
        rmGate.resolve();
        expect(await pending).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: SSH_REAL_BOOM',
        });
      } finally {
        rmSpy.mockRestore();
      }
    });

    it('设备目录:解包中取消停止解包、返回 DOWNLOAD_CANCELLED 且无残留', async () => {
      const total = 80;
      const archive = await buildManyTar(total);
      const abort = new AbortController();
      let unpacked = 0;
      const realLstat = fs.lstat;
      const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((...args: unknown[]) => {
        const target = String(args[0]);
        if (target.includes('.cindy-download-') && target.endsWith('.txt')) {
          unpacked += 1;
          if (!abort.signal.aborted && unpacked === 5) abort.abort();
        }
        return Reflect.apply(realLstat, fs, args);
      }) as typeof fs.lstat);
      try {
        const res = await downloadChatEntry(
          { origin: device, workdir: '/w', absPath: '/w/many' },
          () => undefined,
          makeDeps({
            deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
            deviceOp: vi.fn(async (_id: string, args: Record<string, unknown>) => {
              if (args.op === 'caps') return { ok: true, dirExport: true };
              if (args.op === 'exportDirStart') return { ok: true, transferId: 't-many' };
              return {
                ok: true,
                state: 'done',
                packed: 0,
                sent: archive.length,
                total: archive.length,
                skipped: 0,
                file: { ref: 'peer-many', size: archive.length, sha256: 'd'.repeat(64) },
              };
            }) as ChatDownloadDeps['deviceOp'],
            receivePart: vi.fn(async (_id: string, _part: unknown, destination: string) => {
              await fsp.writeFile(destination, archive);
            }),
          }),
          abort.signal,
        );
        expect(res).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: DOWNLOAD_CANCELLED',
        });
        expect(unpacked).toBeGreaterThanOrEqual(5);
        expect(unpacked).toBeLessThan(total);
        expect(await fsp.readdir(downloads)).toEqual([]);
      } finally {
        lstatSpy.mockRestore();
      }
    });

    it('SSH 目录:解包中取消停止解包、结束远端并返回 DOWNLOAD_CANCELLED', async () => {
      const total = 80;
      const archive = await buildManyTar(total);
      const abort = new AbortController();
      const kill = vi.fn();
      const stream = new PassThrough();
      let delivered = 0;
      let unpacked = 0;
      const realLstat = fs.lstat;
      const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((...args: unknown[]) => {
        const target = String(args[0]);
        if (target.includes('.cindy-download-') && target.endsWith('.txt')) {
          unpacked += 1;
          if (!abort.signal.aborted && unpacked === 5) abort.abort();
        }
        return Reflect.apply(realLstat, fs, args);
      }) as typeof fs.lstat);
      try {
        const res = await downloadChatEntry(
          { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/many' },
          () => undefined,
          makeDeps({
            sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
            sshTar: vi.fn(async () => {
              let offset = 0;
              const push = () => {
                while (offset < archive.length && !stream.destroyed) {
                  const end = Math.min(offset + 16_384, archive.length);
                  const chunk = archive.subarray(offset, end);
                  offset = end;
                  delivered += chunk.length;
                  if (!stream.write(chunk)) {
                    stream.once('drain', push);
                    return;
                  }
                }
                if (!stream.destroyed) stream.end();
              };
              queueMicrotask(push);
              return {
                stream,
                done: new Promise<number | null>(() => undefined),
                stderr: () => '',
                kill,
              };
            }),
          }),
          abort.signal,
        );
        expect(res).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: DOWNLOAD_CANCELLED',
        });
        expect(kill).toHaveBeenCalledTimes(1);
        expect(stream.destroyed).toBe(true);
        expect(delivered).toBeLessThan(archive.length);
        expect(unpacked).toBeGreaterThanOrEqual(5);
        expect(unpacked).toBeLessThan(total);
        expect(await fsp.readdir(downloads)).toEqual([]);
      } finally {
        lstatSpy.mockRestore();
        stream.destroy();
      }
    });

    it('清理持续失败:告警一条、按节流窗口抑制且原错误不变', async () => {
      let clock = (cleanupClock += 120_000);
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const realRm = fsp.rm.bind(fsp);
      const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(((
        ...args: Parameters<typeof fsp.rm>
      ) => {
        if (String(args[0]).includes('.cindy-download-')) {
          return Promise.reject(
            Object.assign(new Error('cleanup private /path'), { code: 'EBUSY' }),
          );
        }
        return realRm(...args);
      }) as typeof fsp.rm);
      const deps = makeDeps({
        sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
        sshTar: vi.fn().mockRejectedValue(new Error('SSH_BOOM')),
      });
      const request = { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' };
      try {
        expect(await downloadChatEntry(request, () => undefined, deps)).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: SSH_BOOM',
        });
        expect(await downloadChatEntry(request, () => undefined, deps)).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: SSH_BOOM',
        });
        expect(logWarn).toHaveBeenCalledTimes(1);
        expect(logWarn).toHaveBeenCalledWith('chat download staging cleanup failed', {
          operation: 'chat-download',
          stage: 'cleanup-staging',
          code: 'EBUSY',
        });
        expect(rmSpy).toHaveBeenCalledWith(expect.stringContaining('.cindy-download-'), {
          recursive: true,
          force: true,
        });
        expect(logWarn.mock.calls[0]).toHaveLength(2);
        expect(Object.keys(logWarn.mock.calls[0][1] as object).sort()).toEqual([
          'code',
          'operation',
          'stage',
        ]);
        expect(JSON.stringify(logWarn.mock.calls)).not.toContain('private');
        expect(JSON.stringify(logWarn.mock.calls)).not.toContain('.cindy-download');
        clock += 60_001;
        expect(await downloadChatEntry(request, () => undefined, deps)).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: SSH_BOOM',
        });
        expect(logWarn).toHaveBeenCalledTimes(2);
      } finally {
        rmSpy.mockRestore();
        nowSpy.mockRestore();
      }
    });

    it('白名单外错误码记 UNKNOWN，取码和写日志抛错不影响原结果', async () => {
      let clock = (cleanupClock += 120_000);
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const realRm = fsp.rm.bind(fsp);
      let cleanupError: unknown = Object.assign(new Error('secret /private/path'), {
        code: 'SECRET_CODE',
      });
      const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(((
        ...args: Parameters<typeof fsp.rm>
      ) => {
        if (String(args[0]).includes('.cindy-download-')) return Promise.reject(cleanupError);
        return realRm(...args);
      }) as typeof fsp.rm);
      const deps = makeDeps({
        sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
        sshTar: vi.fn().mockRejectedValue(new Error('SSH_BOOM')),
      });
      const request = { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' };
      try {
        expect(await downloadChatEntry(request, () => undefined, deps)).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: SSH_BOOM',
        });
        expect(logWarn).toHaveBeenCalledWith('chat download staging cleanup failed', {
          operation: 'chat-download',
          stage: 'cleanup-staging',
          code: 'UNKNOWN',
        });
        const logged = JSON.stringify(logWarn.mock.calls);
        expect(logged).not.toContain('SECRET_CODE');
        expect(logged).not.toContain('/private/path');
        clock += 60_001;
        const throwingError = {};
        Object.defineProperty(throwingError, 'code', {
          get() {
            throw new Error('GETTER_BOOM');
          },
        });
        cleanupError = throwingError;
        logWarn.mockImplementationOnce(() => {
          throw new Error('LOG_BOOM');
        });
        expect(await downloadChatEntry(request, () => undefined, deps)).toEqual({
          ok: false,
          code: 'FETCH_FAILED',
          message: 'Error: SSH_BOOM',
        });
        expect(logWarn).toHaveBeenCalledTimes(2);
      } finally {
        rmSpy.mockRestore();
        nowSpy.mockRestore();
      }
    });

    it('下载已成功但清理失败仍返回成功，日志写失败也不影响结果', async () => {
      const clock = (cleanupClock += 120_000);
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const cache = path.join(tmp, 'cache.bin');
      await fsp.writeFile(cache, 'data');
      const realRm = fsp.rm.bind(fsp);
      const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(((
        ...args: Parameters<typeof fsp.rm>
      ) => {
        if (String(args[0]).includes('.cindy-download-')) {
          return Promise.reject(
            Object.assign(new Error('cleanup private /path'), { code: 'EBUSY' }),
          );
        }
        return realRm(...args);
      }) as typeof fsp.rm);
      logWarn.mockImplementationOnce(() => {
        throw new Error('LOG_BOOM');
      });
      try {
        const res = await downloadChatEntry(
          { origin: device, workdir: '/w', absPath: '/w/report.txt' },
          () => undefined,
          makeDeps({
            fetchFile: vi
              .fn()
              .mockResolvedValue({ ok: true, cachePath: cache, stale: false, size: 4 }),
          }),
        );
        expect(res).toEqual({
          ok: true,
          path: path.join(downloads, 'report.txt'),
          stale: false,
          skipped: 0,
        });
        expect(await fsp.readFile(path.join(downloads, 'report.txt'), 'utf8')).toBe('data');
        expect(logWarn).toHaveBeenCalledTimes(1);
      } finally {
        rmSpy.mockRestore();
        nowSpy.mockRestore();
      }
    });

    it.skipIf(process.platform !== 'win32')(
      '暂存清理遇到深层文件被独占锁持续数秒时在 1 秒内返回、保留原错误且只告警一条',
      async () => {
        let child: ChildProcess | undefined;
        let cleanupStartedAt = 0;
        const realRm = fsp.rm.bind(fsp);
        const cleanupCalls: Array<{ target: string; options: unknown }> = [];
        const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(((
          ...args: Parameters<typeof fsp.rm>
        ) => {
          const target = String(args[0]);
          if (target.includes('.cindy-download-')) {
            cleanupCalls.push({ target, options: args[1] });
          }
          return realRm(...args);
        }) as typeof fsp.rm);
        try {
          const res = await downloadChatEntry(
            { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' },
            () => undefined,
            makeDeps({
              sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
              sshTar: vi.fn(async () => {
                const entries = await fsp.readdir(downloads, { withFileTypes: true });
                const stagingName = entries.find(
                  (entry) => entry.isDirectory() && entry.name.startsWith('.cindy-download-'),
                )?.name;
                expect(stagingName).toBeTruthy();
                const deepDir = path.join(downloads, stagingName!, 'root', 'level-one', 'level-two');
                await fsp.mkdir(deepDir, { recursive: true });
                const lockFile = path.join(deepDir, 'locked.bin');
                await fsp.writeFile(lockFile, 'x');
                child = await holdExclusiveLock(lockFile, 3000);
                cleanupStartedAt = Date.now();
                throw new Error('SSH_BOOM');
              }),
            }),
          );
          const elapsed = Date.now() - cleanupStartedAt;
          expect(res).toEqual({
            ok: false,
            code: 'FETCH_FAILED',
            message: 'Error: SSH_BOOM',
          });
          expect(elapsed).toBeLessThan(1000);
          expect(cleanupCalls.length).toBeGreaterThan(1);
          for (const call of cleanupCalls) {
            expect(call.options).toEqual({ recursive: true, force: true });
          }
          expect(logWarn).toHaveBeenCalledTimes(1);
          expect(logWarn).toHaveBeenCalledWith('chat download staging cleanup failed', {
            operation: 'chat-download',
            stage: 'cleanup-staging',
            code: expect.stringMatching(/^(EBUSY|EPERM|ENOTEMPTY)$/),
          });
        } finally {
          rmSpy.mockRestore();
          await waitChildExit(child);
        }
      },
    );
    it.skipIf(process.platform !== 'win32')(
      '暂存清理先遇到真实 EBUSY 后重试成功，无残留且不告警',
      async () => {
        const archive = await buildTar();
        let child: ChildProcess | undefined;
        try {
          const res = await downloadChatEntry(
            { origin: ssh, workdir: '/home/u/proj', absPath: '/home/u/proj/dist' },
            () => undefined,
            makeDeps({
              sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 1 }),
              sshTar: vi.fn(async () => {
                const entries = await fsp.readdir(downloads, { withFileTypes: true });
                const stagingName = entries.find(
                  (entry) => entry.isDirectory() && entry.name.startsWith('.cindy-download-'),
                )?.name;
                expect(stagingName).toBeTruthy();
                const lockFile = path.join(downloads, stagingName!, 'locked.bin');
                await fsp.writeFile(lockFile, 'x');
                child = await holdExclusiveLock(lockFile, 250);
                const stream = new PassThrough();
                stream.end(archive);
                return { stream, done: Promise.resolve(0), stderr: () => '', kill: vi.fn() };
              }),
            }),
          );
          expect(res).toEqual({
            ok: true,
            path: path.join(downloads, 'dist'),
            stale: false,
            skipped: 0,
          });
          expect(
            await fsp.readFile(path.join(downloads, 'dist', 'Contents', 'a.txt'), 'utf8'),
          ).toBe('hello');
          expect(logWarn).not.toHaveBeenCalled();
          expect(await fsp.readdir(downloads)).toEqual(['dist']);
        } finally {
          await waitChildExit(child);
        }
      },
    );
  });
});

describe('isWorkdirRoot', () => {
  it('按 toWorkdirRel 同一套归一判断是否为工作目录本身', () => {
    expect(isWorkdirRoot('/w/proj', '/w/proj/')).toBe(true);
    expect(isWorkdirRoot('/w/proj/', '/w/./proj')).toBe(true);
    expect(isWorkdirRoot('/w/proj', '/w/proj/a')).toBe(false);
    expect(isWorkdirRoot('C:/Repo', 'c:\\repo\\')).toBe(true);
    expect(isWorkdirRoot('C:\\Repo', 'C:/Repo/sub')).toBe(false);
    expect(isWorkdirRoot('/w/proj', 'C:/w/proj')).toBe(false);
  });
});
