/**
 * startupDiagnostics.test.ts
 * ---------------------------------------------------------------------------
 * 覆盖 issue #758 退出尸检核心 RunMarkerStore 的状态机与分析分类:
 *   - begin / heartbeat / markShutdownBegin / markDisposed / markExited 落盘语义
 *   - analyzePreviousRuns 对 exited / shutdown-begin / running / 活进程 / 损坏
 *     标记的分类与清理
 *   - scanCrashDumps 的递归扫描、时间窗过滤与排序
 *   - issue #11838:标记的 startedAt 取进程启动时刻,退出报告与弹窗详情读出存活下界
 *
 * 全部走 os.tmpdir 下的临时目录，启动入口测试用 Electron stub 提供隔离路径。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const { info, warn, error } = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => '0.0.0-test'),
  },
  crashReporter: { start: vi.fn() },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info,
    warn,
    error,
    debug: vi.fn(),
  }),
}));

// 弹窗详情只依赖标记字段;日志采集与 IPC 校验与本次计时无关,挡掉它们的依赖链。
vi.mock('../log-upload/collectRuntime', () => ({ collectLogsFromDisk: vi.fn() }));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));

import { RunMarkerStore, scanCrashDumps, type RunMarker } from '../startup-diagnostics';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-run-markers-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function readMarker(pid: number): RunMarker {
  return JSON.parse(fs.readFileSync(path.join(tmpDir, `run-${pid}.json`), 'utf8')) as RunMarker;
}

function writeMarker(marker: Partial<RunMarker> & { pid: number }): string {
  const file = path.join(tmpDir, `run-${marker.pid}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: '0.0.1',
      startedAt: '2026-07-07T10:00:00.000Z',
      heartbeatAt: '2026-07-07T10:05:00.000Z',
      heartbeatIntervalMs: 30_000,
      state: 'running',
      ...marker,
    }),
  );
  return file;
}

function makeStore(
  opts: {
    pid?: number;
    alivePids?: number[];
    now?: () => Date;
    bootTimeMs?: number | null;
    processStartedAtMs?: () => number | null;
    sleepSync?: (ms: number) => void;
    platform?: NodeJS.Platform;
    warn?: (msg: string, err?: unknown) => void;
  } = {},
) {
  const now = opts.now ?? (() => new Date());
  return new RunMarkerStore({
    dir: tmpDir,
    pid: opts.pid ?? 111,
    version: '0.0.2',
    now,
    // 进程启动时刻默认与 now 一致(=进程刚起就写标记);慢启动场景由用例显式注入。
    processStartedAtMs: opts.processStartedAtMs ?? (() => now().getTime()),
    isPidAlive: (pid) => (opts.alivePids ?? []).includes(pid),
    bootTimeMs: () => opts.bootTimeMs ?? null,
    sleepSync: opts.sleepSync ?? (() => {}),
    platform: opts.platform,
    warn: opts.warn ?? (() => {}),
  });
}

describe('RunMarkerStore state machine', () => {
  it('begin() persists a running marker with pid/version/heartbeat', () => {
    const store = makeStore({ pid: 42, now: () => new Date('2026-07-07T12:00:00.000Z') });
    store.begin();

    const m = readMarker(42);
    expect(m.state).toBe('running');
    expect(m.pid).toBe(42);
    expect(m.version).toBe('0.0.2');
    expect(m.startedAt).toBe('2026-07-07T12:00:00.000Z');
    expect(m.heartbeatAt).toBe('2026-07-07T12:00:00.000Z');
    expect(m.heartbeatIntervalMs).toBeGreaterThan(0);
  });

  it('heartbeat() refreshes heartbeatAt without touching state', () => {
    let t = new Date('2026-07-07T12:00:00.000Z');
    const store = makeStore({ pid: 42, now: () => t });
    store.begin();

    t = new Date('2026-07-07T12:00:30.000Z');
    store.heartbeat();

    const m = readMarker(42);
    expect(m.heartbeatAt).toBe('2026-07-07T12:00:30.000Z');
    expect(m.startedAt).toBe('2026-07-07T12:00:00.000Z');
    expect(m.state).toBe('running');
  });

  it('heartbeatAsync() writes heartbeatAt asynchronously and never overwrites a concurrent shutdown marker', async () => {
    let t = new Date('2026-07-07T12:00:00.000Z');
    const store = makeStore({ pid: 43, now: () => t });
    store.begin();

    t = new Date('2026-07-07T12:00:30.000Z');
    await store.heartbeatAsync();
    expect(readMarker(43).heartbeatAt).toBe('2026-07-07T12:00:30.000Z');

    t = new Date('2026-07-07T12:01:00.000Z');
    const inflight = store.heartbeatAsync();
    store.markShutdownBegin('before-quit');
    await inflight;
    expect(readMarker(43).state).toBe('shutdown-begin');
    expect(readMarker(43).shutdownReason).toBe('before-quit');
  });

  it('markShutdownBegin records first reason only; markDisposed + markExited finalize', () => {
    const store = makeStore({ pid: 42 });
    store.begin();

    store.markShutdownBegin('before-quit');
    store.markShutdownBegin('uncaughtException'); // 后到的 reason 不覆盖
    expect(readMarker(42).state).toBe('shutdown-begin');
    expect(readMarker(42).shutdownReason).toBe('before-quit');

    store.markDisposed();
    expect(readMarker(42).disposedAt).toBeTruthy();

    store.markExited(0);
    const m = readMarker(42);
    expect(m.state).toBe('exited');
    expect(m.exitCode).toBe(0);
    expect(m.exitedAt).toBeTruthy();
    expect(m.shutdownReason).toBe('before-quit');
  });

  it('markExited without prior shutdown still records exited (forceQuit-like path)', () => {
    const store = makeStore({ pid: 42 });
    store.begin();
    store.markExited(0);
    expect(readMarker(42).state).toBe('exited');
  });

  /*
   * 测试价值（persist 落盘刷盘 + 错误安全）：
   * - 生产入口与可观察结果：RunMarkerStore.begin() / heartbeat() 经 open → write → fsync → close → rename 落盘，
   *   验证刷盘顺序、不支持 fsync 的文件系统降级可继续落盘，以及真实介质/空间故障时保留既有标记、清理 .tmp、不泄漏 fd 且不外泄路径。
   * - Bug／规则依据：生产 Windows NTFS 断电零填充导致 found corrupt run marker；log-upload-and-redaction.md 隐私脱敏边界。
   * - 现有覆盖缺口：旧测试只验证正常 JSON 内容，未验证 fsyncSync 刷盘顺序、句柄关闭与失败后既有文件保护。
   * - 最小失败输入：fsyncSync 分别抛 EINVAL/ENOTSUP/EROFS/EPERM（应降级完成）与 EIO/ENOSPC（应中止并清理 .tmp）。
   * - tier：unit（全部在 os.tmpdir 内隔离执行，无真实等待）。
   */
  it('persist() calls fsyncSync before closeSync and renameSync, leaving no .tmp behind (win32)', () => {
    const order: string[] = [];
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    const origClose = fs.closeSync;
    const origRename = fs.renameSync;
    let openedFd: number | null = null;
    try {
      vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        const fd = origOpen(...args);
        openedFd = fd;
        order.push('open');
        return fd;
      });
      vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        expect(fd).toBe(openedFd);
        order.push('fsync');
        return origFsync(fd);
      });
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        if (fd === openedFd) order.push('close');
        return origClose(fd);
      });
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        order.push('rename');
        return origRename(from, to);
      });

      const store = makeStore({ pid: 42, platform: 'win32' });
      store.begin();

      expect(order).toEqual(['open', 'fsync', 'close', 'rename']);
      expect(readMarker(42).state).toBe('running');
      expect(fs.readdirSync(tmpDir)).toEqual(['run-42.json']);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('persist() fsyncs the marker parent directory after rename on POSIX and closes dirFd even if dir fsync fails', () => {
    const order: string[] = [];
    const warnings: string[] = [];
    const FAKE_DIR_FD = 999_001;
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    const origClose = fs.closeSync;
    const origRename = fs.renameSync;
    let tmpFd: number | null = null;
    try {
      vi.spyOn(fs, 'openSync').mockImplementation((target, flags, ...rest) => {
        if (target === tmpDir && flags === 'r') {
          order.push('open-dir');
          return FAKE_DIR_FD;
        }
        const fd = origOpen(target, flags, ...(rest as []));
        tmpFd = fd;
        order.push('open-tmp');
        return fd;
      });
      vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        if (fd === FAKE_DIR_FD) {
          order.push('fsync-dir');
          throw Object.assign(new Error('EINVAL dir fsync'), { code: 'EINVAL' });
        }
        expect(fd).toBe(tmpFd);
        order.push('fsync-tmp');
        return origFsync(fd);
      });
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        if (fd === FAKE_DIR_FD) {
          order.push('close-dir');
          return;
        }
        if (fd === tmpFd) order.push('close-tmp');
        return origClose(fd);
      });
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        order.push('rename');
        return origRename(from, to);
      });

      const store = makeStore({ pid: 45, platform: 'darwin', warn: (msg) => warnings.push(msg) });
      store.begin();

      expect(order).toEqual([
        'open-tmp',
        'fsync-tmp',
        'close-tmp',
        'rename',
        'open-dir',
        'fsync-dir',
        'close-dir',
      ]);
      expect(readMarker(45).state).toBe('running');
      expect(fs.readdirSync(tmpDir)).toEqual(['run-45.json']);
      expect(warnings).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('heartbeatAsync() syncs tmp handle before rename and aborts cleanly on fatal sync EIO without overwriting marker', async () => {
    let t = new Date('2026-07-07T12:00:00.000Z');
    const warnings: string[] = [];
    const store = makeStore({ pid: 46, now: () => t, platform: 'win32', warn: (msg) => warnings.push(msg) });
    store.begin();

    const order: string[] = [];
    const origPromisesOpen = fs.promises.open;
    const origRename = fs.renameSync;
    try {
      let failNextSync = false;
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const fh = await origPromisesOpen(...args);
        order.push('open-async');
        const origSync = fh.sync.bind(fh);
        const origClose = fh.close.bind(fh);
        fh.sync = async () => {
          order.push('sync-async');
          if (failNextSync) {
            throw Object.assign(new Error(`disk failure at ${tmpDir}`), { code: 'EIO', path: tmpDir });
          }
          return origSync();
        };
        fh.close = async () => {
          order.push('close-async');
          return origClose();
        };
        return fh;
      });
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        order.push('rename');
        return origRename(from, to);
      });

      t = new Date('2026-07-07T12:00:30.000Z');
      await store.heartbeatAsync();
      expect(order).toEqual(['open-async', 'sync-async', 'close-async', 'rename']);
      const afterSuccess = readMarker(46);
      expect(afterSuccess.heartbeatAt).toBe('2026-07-07T12:00:30.000Z');
      expect(fs.readdirSync(tmpDir)).toEqual(['run-46.json']);

      order.length = 0;
      failNextSync = true;
      t = new Date('2026-07-07T12:01:00.000Z');
      await store.heartbeatAsync();

      expect(order).toEqual(['open-async', 'sync-async', 'close-async']);
      expect(readMarker(46)).toEqual(afterSuccess);
      expect(fs.readdirSync(tmpDir)).toEqual(['run-46.json']);
      expect(warnings).toEqual(['failed to persist run marker (code=EIO; will not repeat)']);
      expect(warnings[0]).not.toContain(tmpDir);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(['EINVAL', 'ENOTSUP', 'EROFS', 'EPERM'] as const)(
    'persist() tolerates benign fsyncSync %s and still completes atomic rename',
    (code) => {
      const warnings: string[] = [];
      try {
        vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
          throw Object.assign(new Error(`fsync ${code}`), { code });
        });
        const store = makeStore({ pid: 43, warn: (msg) => warnings.push(msg) });
        store.begin();

        expect(readMarker(43).state).toBe('running');
        expect(fs.readdirSync(tmpDir)).toEqual(['run-43.json']);
        expect(warnings).toEqual([]);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.each(['EIO', 'ENOSPC'] as const)(
    'persist() aborts on fatal fsyncSync %s without overwriting valid marker, leaks no fd, and cleans .tmp',
    (code) => {
      let t = new Date('2026-07-07T12:00:00.000Z');
      const warnings: string[] = [];
      const store = makeStore({ pid: 44, now: () => t, warn: (msg) => warnings.push(msg) });
      store.begin();
      const before = readMarker(44);

      const openedFds: number[] = [];
      const closedFds: number[] = [];
      const origOpen = fs.openSync;
      const origClose = fs.closeSync;
      try {
        vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
          const fd = origOpen(...args);
          openedFds.push(fd);
          return fd;
        });
        vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
          closedFds.push(fd);
          return origClose(fd);
        });
        vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
          throw Object.assign(new Error(`disk failure at ${tmpDir}`), { code, path: tmpDir });
        });

        t = new Date('2026-07-07T12:01:00.000Z');
        store.heartbeat();

        expect(readMarker(44)).toEqual(before);
        expect(fs.readdirSync(tmpDir)).toEqual(['run-44.json']);
        expect(openedFds).toHaveLength(1);
        expect(closedFds).toContain(openedFds[0]);
        expect(warnings).toEqual([`failed to persist run marker (code=${code}; will not repeat)`]);
        expect(warnings[0]).not.toContain(tmpDir);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );
});

describe('analyzePreviousRuns classification', () => {
  it('returns [] on a fresh (non-existent) directory', () => {
    const store = new RunMarkerStore({
      dir: path.join(tmpDir, 'does-not-exist'),
      pid: 111,
      version: '0.0.2',
      isPidAlive: () => false,
      warn: () => {},
    });
    expect(store.analyzePreviousRuns()).toEqual([]);
  });

  it('dead pid + running → abnormal, marker removed', () => {
    const file = writeMarker({ pid: 900, state: 'running' });
    const reports = makeStore().analyzePreviousRuns();

    expect(reports).toHaveLength(1);
    expect(reports[0].kind).toBe('abnormal');
    expect(reports[0].marker?.pid).toBe(900);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('dead pid + shutdown-begin → shutdown-incomplete, marker removed', () => {
    const file = writeMarker({ pid: 901, state: 'shutdown-begin', shutdownReason: 'before-quit' });
    const reports = makeStore().analyzePreviousRuns();

    expect(reports[0].kind).toBe('shutdown-incomplete');
    expect(reports[0].marker?.shutdownReason).toBe('before-quit');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('dead pid + exited + exitCode 0 → clean, marker removed', () => {
    const file = writeMarker({ pid: 902, state: 'exited', exitCode: 0 });
    const reports = makeStore().analyzePreviousRuns();

    expect(reports[0].kind).toBe('clean');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('dead pid + exited + non-zero exitCode → crash-exit, marker removed', () => {
    const file = writeMarker({ pid: 908, state: 'exited', exitCode: 1, shutdownReason: 'render-process-gone:crashed' });
    const reports = makeStore().analyzePreviousRuns();

    expect(reports[0].kind).toBe('crash-exit');
    expect(reports[0].marker?.exitCode).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('alive pid → still-running, marker kept', () => {
    const file = writeMarker({ pid: 903, state: 'running' });
    const reports = makeStore({ alivePids: [903] }).analyzePreviousRuns();

    expect(reports[0].kind).toBe('still-running');
    expect(fs.existsSync(file)).toBe(true);
  });

  /*
   * 测试价值（损坏原因细分 + 瞬态读锁区分 + stale .tmp 清理）：
   * - 生产入口与可观察结果：RunMarkerStore.analyzePreviousRuns() 对空文件 / 全 \0 断电零填充 /
   *   截断 JSON / 非法 schema 分别产出固定枚举 corruptReason 并清理坏文件；对 ENOENT 静默跳过；
   *   对 EBUSY/EACCES/EPERM 短重试后若仍锁定则产出 unreadable 且保留文件；清理已死进程的残留 .tmp。
   * - Bug／规则依据：Windows NTFS 断电零填充与杀软瞬态读锁混为一谈且误删/误报崩溃；
   *   log-upload-and-redaction.md 禁止日志带出原始内容或本机路径。
   * - 现有覆盖缺口：旧测试仅有一条截断 JSON 用例，未区分原因码、读锁、ENOENT 与残留 .tmp。
   * - 最小失败输入：0B、128B 全 0x00、含敏感串截断 JSON、非法 schema、EBUSY/EACCES/EPERM/ENOENT、死/活 pid .tmp。
   * - tier：unit（注入无等待 sleepSync，单文件耗时保持 <5s）。
   */
  it.each([
    ['empty', Buffer.alloc(0), 'empty', 0],
    ['null-bytes (NTFS power-loss zero-fill)', Buffer.alloc(128, 0), 'null-bytes', 128],
    [
      'invalid-json (truncated)',
      Buffer.from('{"pid": 904, "secret": "TOP_SECRET_MARKER_LEAK"', 'utf8'),
      'invalid-json',
      47,
    ],
    [
      'invalid-schema (missing pid/state)',
      Buffer.from('{"secret":"TOP_SECRET_MARKER_LEAK"}', 'utf8'),
      'invalid-schema',
      35,
    ],
    [
      'invalid-schema (invalid state enum)',
      Buffer.from('{"pid":904,"state":"bogus"}', 'utf8'),
      'invalid-schema',
      27,
    ],
  ] as const)('corrupt marker (%s) → corrupt with reason=%s, file removed', (_label, content, expectedReason, expectedSize) => {
    const file = path.join(tmpDir, 'run-904.json');
    fs.writeFileSync(file, content);
    const reports = makeStore().analyzePreviousRuns();

    expect(reports).toEqual([
      {
        kind: 'corrupt',
        file,
        corruptReason: expectedReason,
        fileSizeBytes: expectedSize,
      },
    ]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('ENOENT between readdir and readFile is silently skipped without warning or unlink', () => {
    const file = writeMarker({ pid: 910, state: 'running' });
    const warnings: string[] = [];
    const sleeps: number[] = [];
    const origReadFile = fs.readFileSync;
    try {
      vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
        if (target === file) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return origReadFile(target, ...(rest as []));
      });
      const reports = makeStore({
        sleepSync: (ms) => sleeps.push(ms),
        warn: (msg) => warnings.push(msg),
      }).analyzePreviousRuns();

      expect(reports).toEqual([]);
      expect(sleeps).toEqual([]);
      expect(warnings).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(['EBUSY', 'EACCES', 'EPERM'] as const)(
    'transient %s lock that clears on retry is classified normally',
    (code) => {
      const file = writeMarker({ pid: 911, state: 'running' });
      const sleeps: number[] = [];
      let attempts = 0;
      const origReadFile = fs.readFileSync;
      try {
        vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
          if (target === file && attempts < 2) {
            attempts += 1;
            throw Object.assign(new Error(`locked ${code}`), { code });
          }
          return origReadFile(target, ...(rest as []));
        });
        const reports = makeStore({ sleepSync: (ms) => sleeps.push(ms) }).analyzePreviousRuns();

        expect(reports).toHaveLength(1);
        expect(reports[0].kind).toBe('abnormal');
        expect(reports[0].marker?.pid).toBe(911);
        expect(sleeps).toEqual([15, 15]);
        expect(fs.existsSync(file)).toBe(false);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.each(['EBUSY', 'EACCES', 'EPERM'] as const)(
    'persistent %s lock → unreadable with errno code, file kept untouched',
    (code) => {
      const file = writeMarker({ pid: 912, state: 'running' });
      const sleeps: number[] = [];
      const origReadFile = fs.readFileSync;
      try {
        vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
          if (target === file) {
            throw Object.assign(new Error(`locked ${file}`), { code, path: file });
          }
          return origReadFile(target, ...(rest as []));
        });
        const reports = makeStore({ sleepSync: (ms) => sleeps.push(ms) }).analyzePreviousRuns();

        expect(reports).toEqual([{ kind: 'unreadable', file, errorCode: code }]);
        expect(sleeps).toEqual([15, 15]);
        expect(fs.existsSync(file)).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it('non-transient read error (EIO) does not retry and preserves the file as unreadable', () => {
    const file = writeMarker({ pid: 913, state: 'running' });
    const sleeps: number[] = [];
    const origReadFile = fs.readFileSync;
    try {
      vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
        if (target === file) {
          throw Object.assign(new Error('disk error'), { code: 'EIO' });
        }
        return origReadFile(target, ...(rest as []));
      });
      const reports = makeStore({ sleepSync: (ms) => sleeps.push(ms) }).analyzePreviousRuns();

      expect(reports).toEqual([{ kind: 'unreadable', file, errorCode: 'EIO' }]);
      expect(sleeps).toEqual([]);
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('cleans stale .tmp and .async.tmp left by dead pid while preserving live-pid and own-pid temp files', () => {
    const deadTmp = path.join(tmpDir, 'run-920.json.920.tmp');
    const deadAsyncTmp = path.join(tmpDir, 'run-920.json.920.async.tmp');
    const aliveTmp = path.join(tmpDir, 'run-921.json.921.tmp');
    const aliveAsyncTmp = path.join(tmpDir, 'run-921.json.921.async.tmp');
    const ownTmp = path.join(tmpDir, 'run-111.json.111.tmp');
    const ownAsyncTmp = path.join(tmpDir, 'run-111.json.111.async.tmp');
    for (const f of [deadTmp, deadAsyncTmp, aliveTmp, aliveAsyncTmp, ownTmp, ownAsyncTmp]) {
      fs.writeFileSync(f, '{"partial":');
    }

    const reports = makeStore({ pid: 111, alivePids: [921] }).analyzePreviousRuns();

    expect(reports).toEqual([]);
    expect(fs.existsSync(deadTmp)).toBe(false);
    expect(fs.existsSync(deadAsyncTmp)).toBe(false);
    expect(fs.existsSync(aliveTmp)).toBe(true);
    expect(fs.existsSync(aliveAsyncTmp)).toBe(true);
    expect(fs.existsSync(ownTmp)).toBe(true);
    expect(fs.existsSync(ownAsyncTmp)).toBe(true);
  });

  it('own-pid marker and non-marker files are skipped', () => {
    writeMarker({ pid: 111, state: 'running' }); // 自己的 pid
    fs.writeFileSync(path.join(tmpDir, 'other.txt'), 'x');
    const reports = makeStore({ pid: 111 }).analyzePreviousRuns();
    expect(reports).toEqual([]);
  });

  // issue #10071:Windows 更新在 Modern Standby 里直接重启,冻结的进程收不到 session-end,
  // 标记停在 running,下次启动误报「上次意外退出」。
  it('suspend → system rebooted while still asleep → ended-asleep, not abnormal', () => {
    let t = new Date('2026-11-11T01:01:04.000Z');
    const prev = makeStore({ pid: 930, now: () => t });
    prev.begin();
    t = new Date('2026-11-11T19:11:23.000Z');
    prev.heartbeat();
    prev.markSuspended();

    const reports = makeStore({ bootTimeMs: Date.parse('2026-11-12T01:00:00.000Z') }).analyzePreviousRuns();
    expect(reports).toMatchObject([{ kind: 'ended-asleep', marker: { pid: 930 } }]);
  });

  it.each([
    ['已唤醒(收到 resume)', { resumed: true, heartbeatAt: '2026-11-11T19:11:23.000Z', boot: '2026-11-12T01:00:00.000Z' }],
    ['睡下后心跳还在走(进程醒过)', { resumed: false, heartbeatAt: '2026-11-11T20:00:00.000Z', boot: '2026-11-12T01:00:00.000Z' }],
    ['系统没有重启过', { resumed: false, heartbeatAt: '2026-11-11T19:11:23.000Z', boot: '2026-11-01T00:00:00.000Z' }],
  ])('%s → still abnormal', (_label, c) => {
    let t = new Date('2026-11-11T19:11:23.000Z');
    const prev = makeStore({ pid: 931, now: () => t });
    prev.begin();
    prev.markSuspended();
    if (c.resumed) prev.markResumed();
    t = new Date(c.heartbeatAt);
    prev.heartbeat();

    const reports = makeStore({ bootTimeMs: Date.parse(c.boot) }).analyzePreviousRuns();
    expect(reports[0].kind).toBe('abnormal');
  });

  it('mixed markers classified independently', () => {
    writeMarker({ pid: 905, state: 'running' });
    writeMarker({ pid: 906, state: 'exited' });
    writeMarker({ pid: 907, state: 'running' });

    const reports = makeStore({ alivePids: [907] }).analyzePreviousRuns();
    const byKind = Object.fromEntries(reports.map((r) => [r.marker?.pid, r.kind]));
    expect(byKind).toEqual({ 905: 'abnormal', 906: 'clean', 907: 'still-running' });
  });
});

// 实测 Windows 用户日志:10-14 写下的标记 pid 被别的进程复用,连续 9 天每次启动都报
// 「another instance appears to be running」,误导「旧进程残留」的排查,真实退出结论也丢了。
describe('resolveReusedPids', () => {
  const markerStartedAt = '2026-07-07T10:00:00.000Z';
  const startTimesOf = (entries: Array<[number, number]>) => async () => new Map(entries);
  const reusedAt = Date.parse('2026-07-16T08:00:00.000Z');

  it('PID 已被更晚启动的进程占用 → 按标记状态补出退出结论并清掉标记', async () => {
    const file = writeMarker({ pid: 2184, state: 'running', startedAt: markerStartedAt });
    const store = makeStore({ alivePids: [2184] });
    const stillRunning = store.analyzePreviousRuns();

    const resolved = await store.resolveReusedPids(stillRunning, startTimesOf([[2184, reusedAt]]));

    expect(resolved).toEqual([
      expect.objectContaining({ kind: 'abnormal', pidReusedSince: '2026-07-16T08:00:00.000Z' }),
    ]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each([
    ['PID 已被复用', [[2186, reusedAt]] as Array<[number, number]>],
    ['启动时刻读不到', [] as Array<[number, number]>],
    [
      '占用者仍是旧实例本身',
      [[2186, Date.parse(markerStartedAt) - 1_000]] as Array<[number, number]>,
    ],
  ])('核对前旧实例已正常退出(%s)→ 按重读的 exited 标记判 clean 并清掉标记', async (_label, entries) => {
    writeMarker({ pid: 2186, state: 'running', startedAt: markerStartedAt });
    const store = makeStore({ alivePids: [2186] });
    const stillRunning = store.analyzePreviousRuns();
    const file = writeMarker({ pid: 2186, state: 'exited', exitCode: 0, startedAt: markerStartedAt });

    const resolved = await store.resolveReusedPids(stillRunning, startTimesOf(entries));

    expect(resolved).toEqual([expect.objectContaining({ kind: 'clean' })]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each([
    ['启动时刻读不到', [] as Array<[number, number]>],
    [
      '占用者早于标记启动(就是写标记的实例)',
      [[2185, Date.parse(markerStartedAt) - 1_000]] as Array<[number, number]>,
    ],
  ])('%s → 保持 still-running,标记保留', async (_label, entries) => {
    const file = writeMarker({ pid: 2185, state: 'running', startedAt: markerStartedAt });
    const store = makeStore({ alivePids: [2185] });

    const resolved = await store.resolveReusedPids(store.analyzePreviousRuns(), startTimesOf(entries));

    expect(resolved).toEqual([expect.objectContaining({ kind: 'still-running' })]);
    expect(resolved[0].pidReusedSince).toBeUndefined();
    expect(fs.existsSync(file)).toBe(true);
  });
});

// issue #11838:标记在 crashReporter 初始化之后才写,慢启动时进程已经跑了几十秒。
// startedAt 若取写标记时刻,退出报告会把存活时长报成「~0s alive」。
describe('exit-diagnosis 存活计时(issue #11838)', () => {
  const processStartedAtMs = Date.parse('2026-07-07T12:00:00.000Z');
  const markerWrittenAtMs = processStartedAtMs + 21_000;

  it('begin() 的 startedAt 取进程启动时刻,heartbeatAt 仍是写标记时刻', () => {
    const store = makeStore({
      pid: 4242,
      now: () => new Date(markerWrittenAtMs),
      processStartedAtMs: () => processStartedAtMs,
    });
    store.begin();

    const m = readMarker(4242);
    expect(m.startedAt).toBe('2026-07-07T12:00:00.000Z');
    expect(m.heartbeatAt).toBe('2026-07-07T12:00:21.000Z');
    expect(m.heartbeatIntervalMs).toBe(30_000);
  });

  it.each([
    ['21 秒', 21_000],
    // 21.8 秒的间隔只证明进程活了至少 21 个完整秒:存活下界必须向下取整,四舍五入会
    // 报成 22 秒(维护者在 #11838 里明确要求向下取整)。
    ['21.8 秒(仍只报 21 秒)', 21_800],
  ])('重启读回「启动后第 %s 写标记、未等到首个周期心跳」的记录:主日志与弹窗详情都读出存活下界与心跳间隔', async (_label, gapMs) => {
    // 上一实例:进程启动后才写标记,还没等到首个 30s 周期心跳就异常结束。
    // 标记由生产写入口 RunMarkerStore.begin() 落盘,不是手写 JSON。
    const markerWrittenAtMs = processStartedAtMs + gapMs;
    const markerDir = path.join(tmpDir, 'diagnostics', 'run-markers');
    fs.mkdirSync(markerDir, { recursive: true });
    new RunMarkerStore({
      dir: markerDir,
      pid: 999999,
      version: '0.0.2',
      now: () => new Date(markerWrittenAtMs),
      processStartedAtMs: () => processStartedAtMs,
      warn: () => {},
    }).begin();

    const getPath = vi.mocked(app.getPath);
    getPath.mockImplementation((name) =>
      name === 'userData' ? tmpDir : path.join(tmpDir, 'crashDumps'),
    );
    error.mockClear();
    const exitListeners = new Set(process.listeners('exit'));
    // 假计时器:initStartupDiagnostics() 会起 30s 心跳 interval,真跑会在用例结束后
    // 继续写盘(afterEach 已删掉临时目录),下面 finally 清掉它。
    vi.useFakeTimers();
    try {
      // reset-modules: 模拟一次重启,重建幂等的诊断单例。
      vi.resetModules();
      const { initStartupDiagnostics, getPreviousRunReports } = await import('../startup-diagnostics');
      initStartupDiagnostics();

      const abnormalLine = error.mock.calls
        .map((call) => String(call[0]))
        .find((line) => line.includes('NO exit record'));
      expect(abnormalLine).toContain('alive at least 21s');
      expect(abnormalLine).toContain('heartbeat interval 30s');

      const { createCrashDiagnosisService } = await import('../crash-diagnosis');
      const service = createCrashDiagnosisService({
        reports: getPreviousRunReports,
        collect: vi.fn(),
        currentRunStartedAt: Date.now(),
      });
      const details = service.summary()?.details ?? '';
      expect(details).toContain('"aliveAtLeastSec":21');
      expect(details).toContain('"heartbeatIntervalSec":30');
    } finally {
      for (const listener of process.listeners('exit')) {
        if (!exitListeners.has(listener)) process.off('exit', listener);
      }
      vi.clearAllTimers();
      vi.useRealTimers();
      getPath.mockImplementation(() => os.tmpdir());
      vi.restoreAllMocks();
    }
  });
});

describe('scanCrashDumps', () => {
  it('finds nested .dmp files within window, sorted by mtime desc; ignores old and non-dmp', () => {
    const reportsDir = path.join(tmpDir, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });

    const now = Date.now();
    const fresh1 = path.join(reportsDir, 'a.dmp');
    const fresh2 = path.join(tmpDir, 'b.DMP');
    const stale = path.join(reportsDir, 'old.dmp');
    const noise = path.join(reportsDir, 'meta.txt');
    for (const f of [fresh1, fresh2, stale, noise]) fs.writeFileSync(f, 'x');
    fs.utimesSync(fresh1, new Date(now - 1000), new Date(now - 1000));
    fs.utimesSync(fresh2, new Date(now - 5000), new Date(now - 5000));
    fs.utimesSync(stale, new Date(now - 30 * 24 * 3600 * 1000), new Date(now - 30 * 24 * 3600 * 1000));

    const { dumps, errorCode } = scanCrashDumps(tmpDir, now - 14 * 24 * 3600 * 1000);
    expect(dumps.map((d) => d.path)).toEqual([fresh1, fresh2]);
    expect(errorCode).toBeNull();
  });

  it('reports ENOENT for a missing directory', () => {
    expect(scanCrashDumps(path.join(tmpDir, 'nope'), 0)).toEqual({ dumps: [], errorCode: 'ENOENT' });
  });
});

describe('startup crash dump diagnostics', () => {
  it.each(['empty', 'unreadable', 'recent dump', 'partial scan'] as const)(
    'reports the scan result at startup (%s)',
    async (scenario) => {
      const dumpDir = path.join(tmpDir, 'Crashpad');
      const markerDir = path.join(tmpDir, 'diagnostics', 'run-markers');
      fs.mkdirSync(markerDir, { recursive: true });
      // 损坏的旧标记会触发同一 dump 扫描入口，无需探测真实进程。
      fs.writeFileSync(path.join(markerDir, 'run-123.json'), '{');

      if (scenario === 'unreadable') {
        fs.writeFileSync(dumpDir, 'not a directory');
      } else {
        fs.mkdirSync(dumpDir);
      }
      const dumpFile = path.join(dumpDir, 'recent.dmp');
      if (scenario === 'recent dump' || scenario === 'partial scan') {
        fs.writeFileSync(dumpFile, 'synthetic dump');
      }

      const blockedDir = path.join(dumpDir, 'blocked');
      if (scenario === 'partial scan') {
        fs.mkdirSync(blockedDir);
        const readdirWithBlockedChild = new Proxy(fs.readdirSync, {
          apply(readDir, receiver, args) {
            if (args[0] === blockedDir) {
              throw Object.assign(new Error(`cannot read ${blockedDir}`), {
                code: 'EACCES',
                path: blockedDir,
              });
            }
            return Reflect.apply(readDir, receiver, args);
          },
        });
        vi.spyOn(fs, 'readdirSync').mockImplementation(readdirWithBlockedChild);
      }

      const getPath = vi.mocked(app.getPath);
      getPath.mockImplementation((name) => (name === 'crashDumps' ? dumpDir : tmpDir));
      warn.mockClear();
      const exitListeners = new Set(process.listeners('exit'));
      vi.useFakeTimers();
      try {
        // reset-modules: 每组输入独立模拟一次启动，重建幂等的诊断单例。
        vi.resetModules();
        const { initStartupDiagnostics } = await import('../startup-diagnostics');
        initStartupDiagnostics();

        if (scenario === 'unreadable' || scenario === 'partial scan') {
          const code = scenario === 'unreadable' ? 'ENOTDIR' : 'EACCES';
          expect(warn).toHaveBeenCalledWith(`[exit-diagnosis] crash dump scan incomplete (code=${code})`);
        }
        if (scenario === 'empty') {
          expect(warn).toHaveBeenCalledWith(
            `[exit-diagnosis] no crash dumps found under ${dumpDir} in the last 14 days`,
          );
        } else {
          expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('no crash dumps found'));
        }
        if (scenario === 'recent dump' || scenario === 'partial scan') {
          expect(warn).toHaveBeenCalledWith(expect.stringContaining(dumpFile));
        }
      } finally {
        for (const listener of process.listeners('exit')) {
          if (!exitListeners.has(listener)) process.off('exit', listener);
        }
        vi.clearAllTimers();
        vi.useRealTimers();
        getPath.mockReset();
        vi.restoreAllMocks();
      }
    },
  );

  /*
   * 测试价值（启动日志脱敏与崩溃判定边界）：
   * - 生产入口与可观察结果：initStartupDiagnostics() 对损坏标记只打 basename + 固定枚举 reason + size，
   *   不泄露原始内容与完整目录路径；对读锁标记只打 basename + 系统错误码且不触发崩溃 dump 扫描或 crash-backfill。
   * - Bug／规则依据：log-upload-and-redaction.md 隐私脱敏红线与 crashTriggers.ts 补传边界。
   * - 现有覆盖缺口：相邻测试未验证 initStartupDiagnostics 日志行脱敏，也未验证 unreadable 不触发 hadAbnormal/backfill。
   * - 最小失败输入：含敏感串的损坏 marker（run-904.json）与持续返回 EBUSY 的 marker（run-905.json）。
   * - tier：unit（拦截 Atomics.wait 避免真实等待，单文件耗时保持 <5s）。
   */
  it.each(['corrupt-with-secret', 'unreadable-ebusy'] as const)(
    'logs sanitized reason/code without leaking path or content and gates abnormal handling (%s)',
    async (scenario) => {
      const dumpDir = path.join(tmpDir, 'Crashpad');
      const markerDir = path.join(tmpDir, 'diagnostics', 'run-markers');
      fs.mkdirSync(dumpDir, { recursive: true });
      fs.mkdirSync(markerDir, { recursive: true });

      const secret = 'TOP_SECRET_MARKER_LEAK_98765';
      const targetFile = path.join(
        markerDir,
        scenario === 'corrupt-with-secret' ? 'run-904.json' : 'run-905.json',
      );
      fs.writeFileSync(targetFile, `{"secret":"${secret}"`);

      if (scenario === 'unreadable-ebusy') {
        const origReadFile = fs.readFileSync;
        vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
          if (target === targetFile) {
            throw Object.assign(new Error(`EBUSY reading ${targetFile}`), {
              code: 'EBUSY',
              path: targetFile,
            });
          }
          return origReadFile(target, ...(rest as []));
        });
        vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
      }

      const getPath = vi.mocked(app.getPath);
      getPath.mockImplementation((name) => (name === 'crashDumps' ? dumpDir : tmpDir));
      warn.mockClear();
      const exitListeners = new Set(process.listeners('exit'));
      vi.useFakeTimers();
      try {
        // reset-modules: 独立模拟启动入口以重建幂等的诊断单例。
        vi.resetModules();
        const { initStartupDiagnostics, getPreviousRunReports } = await import('../startup-diagnostics');
        const { shouldBackfillForReportKind } = await import('../log-upload/crashTriggers');
        initStartupDiagnostics();

        const warnLines = warn.mock.calls.map((call) => call.map(String).join(' '));
        const reports = getPreviousRunReports();
        if (scenario === 'corrupt-with-secret') {
          expect(reports).toMatchObject([{ kind: 'corrupt', corruptReason: 'invalid-json' }]);
          expect(shouldBackfillForReportKind(reports[0].kind)).toBe(true);
          expect(warnLines).toContainEqual(
            expect.stringContaining(
              `[exit-diagnosis] found corrupt run marker run-904.json (reason=invalid-json, size=${Buffer.byteLength(`{"secret":"${secret}"`)})`,
            ),
          );
          const markerWarn = warnLines.find((l) => l.includes('run-904.json'))!;
          expect(markerWarn).not.toContain(secret);
          expect(markerWarn).not.toContain(tmpDir);
          expect(warnLines).toContainEqual(expect.stringContaining('no crash dumps found'));
          expect(fs.existsSync(targetFile)).toBe(false);
        } else {
          expect(reports).toMatchObject([{ kind: 'unreadable', errorCode: 'EBUSY' }]);
          expect(shouldBackfillForReportKind(reports[0].kind)).toBe(false);
          expect(warnLines).toContainEqual(
            '[exit-diagnosis] unable to read run marker run-905.json (code=EBUSY) — skipped without deleting',
          );
          const markerWarn = warnLines.find((l) => l.includes('run-905.json'))!;
          expect(markerWarn).not.toContain(secret);
          expect(markerWarn).not.toContain(tmpDir);
          expect(warnLines).not.toContainEqual(expect.stringContaining('no crash dumps found'));
          expect(fs.existsSync(targetFile)).toBe(true);
        }
      } finally {
        for (const listener of process.listeners('exit')) {
          if (!exitListeners.has(listener)) process.off('exit', listener);
        }
        vi.clearAllTimers();
        vi.useRealTimers();
        getPath.mockReset();
        vi.restoreAllMocks();
      }
    },
  );
});
